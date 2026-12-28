import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import mongoose from '../model/mongoose.js';
import { accountWork, Tenant } from '../modules/tenancy.js';
import { Decision } from '../model/decision.js';
import { Project } from '../model/project.js';
import { changeDecision, readDecision, readDecisionHistory, readDecisionMemory } from '../services/decision_service.js';
import { projectWork } from '../services/project_service.js';
import { buildCollectionName, getTypesenseClient, searchAll, searchMcp } from '../modules/typesense.js';
import { memoryTools } from '../apps/mcp/tools/memory.js';
import { applyPublicAppToolProfile } from '../apps/mcp/tools/profile.js';
import { slimSearchResults } from '../apps/mcp/tools/search-results.js';
import { getRequiredScopesForTool } from '../modules/oauth.js';
import router from '../routes/api.js';

const oid = () => new mongoose.Types.ObjectId();
const host = 'synthetic-decisions';
const owner = oid();
const project = oid();
const otherProject = oid();
const key = 'release-day';
const choice = (expected_version, day) => ({ expected_version, title: 'Release day', content: 'Ship on ' + day, tags: ['release'] });
const query = (value) => ({ select() { return this; }, lean: async () => value });
const fixtureKey = ({ host_id, project, key }) => JSON.stringify([host_id, String(project), key]);

test('one version wins and revoked choices remain accessible only from explicit history', async (t) => {
	const rows = new Map();
	const authorize = (hostId, projectId = project) => {
		assert.ok(['synthetic-decisions', 'other-tenant'].includes(hostId));
		return [project, otherProject].find((id) => String(id) === String(projectId));
	};
	t.mock.method(projectWork, 'acquire', async (hostId, projectId) => ({ projectId: authorize(hostId, projectId), publish: (callback) => callback('synthetic-session'), release: async () => {} }));
	t.mock.method(Project, 'findOneAndUpdate', ({ host_id, _id }) => query({ _id: authorize(host_id, _id) }));
	t.mock.method(Tenant, 'updateOne', async ({ host_id }, { $set }, { session }) => {
		assert.ok([host, 'other-tenant'].includes(host_id));
		assert.ok($set.index_revision);
		assert.equal(session, 'synthetic-session');
		return { matchedCount: 1 };
	});
	t.mock.method(Decision, 'init', async () => {});
	t.mock.method(Decision, 'create', async ([row], options) => {
		assert.equal(options.session, 'synthetic-session');
		if (rows.has(fixtureKey(row))) throw Object.assign(new Error('Duplicate key'), { code: 11000 });
		const persisted = { ...row, _id: oid(), history: [] };
		rows.set(fixtureKey(row), persisted);
		return [persisted];
	});
	t.mock.method(Decision, 'findOneAndUpdate', (filter, [stage], options) => {
		assert.equal(options.session, 'synthetic-session');
		assert.ok(options.updatePipeline);
		const row = rows.get(fixtureKey(filter));
		if (!row || row.version !== filter.version || (filter.current && !row.current)) return query(null);
		const { current, history, version, updatedAt } = stage.$set;
		assert.equal(version, filter.version + 1);
		assert.deepEqual(history.$cond[0], { $ne: ['$current', null] });
		const [existing, change] = history.$cond[1].$concatArrays[1][0].$mergeObjects;
		assert.equal(existing, '$current');
		if (row.current) row.history.push({ ...row.current, ...change });
		Object.assign(row, { version, current: current.$literal, updatedAt });
		return query(row);
	});
	t.mock.method(Decision, 'findOne', (filter) => {
		if (filter.key) return query(rows.get(fixtureKey(filter)));
		assert.deepEqual(filter.current, { $ne: null });
		return query([...rows.values()].find((row) => String(row._id) === filter._id && row.host_id === filter.host_id && row.current));
	});
	t.mock.method(Decision, 'aggregate', async ([{ $match }, { $project }]) => {
		const row = rows.get(fixtureKey($match));
		const [, offset, limit] = $project.history.$slice;
		return row ? [{ ...row, total: row.history.length, history: row.history.toReversed().slice(offset, offset + limit) }] : [];
	});

	const write = (version, day) => changeDecision(host, owner, undefined, key, choice(version, day));
	await assert.rejects(changeDecision(host, owner, project, key, choice(undefined, 'Friday')), { status: 400 });
	const initial = await Promise.allSettled([write(0, 'Friday'), write(0, 'Friday')]);
	assert.equal(initial.filter(({ status }) => status === 'fulfilled').length, 1);
	assert.equal(initial.find(({ status }) => status === 'rejected').reason.code, 'decision_conflict');
	const friday = await readDecision(host, undefined, key);
	assert.equal(friday.current.content, 'Ship on Friday');
	assert.equal(friday.history, undefined);
	const results = await Promise.allSettled([write(1, 'Tuesday'), write(1, 'Tuesday')]);
	assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
	assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'decision_conflict');
	assert.equal((await readDecisionMemory(host, friday.id)).content, 'Ship on Tuesday');
	assert.equal(await readDecisionMemory('other-tenant', friday.id), null);
	assert.equal((await readDecisionHistory(host, project, key)).history[0].content, 'Ship on Friday');

	await changeDecision(host, owner, undefined, key, { expected_version: 2 }, { revoke: true });
	assert.equal(await readDecisionMemory(host, friday.id), null);
	assert.equal((await readDecision(host, undefined, key)).current, null);
	const history = await readDecisionHistory(host, project, key, { limit: 1 });
	assert.equal(history.version, 3);
	assert.deepEqual(history.history.map(({ content, state }) => [content, state]), [['Ship on Tuesday', 'revoked']]);
	assert.equal(history.next_offset, 1);
	assert.deepEqual((await readDecisionHistory(host, project, key, { offset: history.next_offset })).history.map(({ state }) => state), ['superseded']);
	await assert.rejects(changeDecision(host, owner, project, key, { expected_version: 3 }, { revoke: true }), { status: 409 });
	assert.equal((await changeDecision(host, owner, otherProject, key, choice(0, 'Wednesday'))).version, 1);
	assert.equal((await changeDecision('other-tenant', owner, project, key, choice(0, 'Thursday'))).version, 1);
	assert.equal((await write(3, 'Saturday')).version, 4);
	assert.equal((await readDecisionHistory(host, project, key)).history.length, 2);
});

test('default, direct, and shared AI retrieval use current Mongo content and discard stale indexed decision hits', async (t) => {
	const id = oid();
	let current = choice(1, 'Tuesday');
	t.mock.method(Decision, 'aggregate', async ([{ $match }, { $project }, , { $facet }]) => {
		assert.equal($match.host_id, host);
		assert.deepEqual($match.current, { $ne: null });
		assert.equal($project.history, undefined);
		if (!current || ($match.project && !$match.project.equals(project))) return [{ count: [], rows: [] }];
		const offset = $facet.rows[0].$skip;
		return [{ count: [{ total: 1 }], rows: offset === 0 ? [{ _id: id, key, project, current, version: 2, updatedAt: new Date() }] : [] }];
	});
	noHealth(t);
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const ts = getTypesenseClient();
	const memory = buildCollectionName('memory', host);
	const stale = { id: 'decision-' + id + '_chunk_0', source_id: 'decision-' + id, content: 'Ship on Friday', claim: 'old-claim' };
	const legacy = { id: String(oid()), content: 'Unversioned memory' };
	const indexed = (collection, search, params = {}) => {
		const size = search.limit ?? search.per_page ?? params.per_page;
		const offset = search.offset ?? ((search.page ?? 1) - 1) * size;
		const docs = collection === memory ? [stale, legacy] : [];
		return { found: docs.length, hits: docs.slice(offset, offset + size).map((document) => ({ document })) };
	};
	t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => name ? { fields: [] } : [{ name: memory }],
		update: async () => {},
		documents: () => ({ search: async (params) => indexed(name, params) }),
	}));
	t.mock.method(ts.multiSearch, 'perform', async ({ searches }, params) => ({ results: searches.map((search) => indexed(search.collection, search, params)) }));
	const request = async (path, body) => {
		const handler = router.stack.find((layer) => layer.route?.path === path).route.stack.at(-1).handle;
		let payload;
		await handler({ host_id: host, body }, Object.assign(new EventEmitter(), { json: (data) => { payload = data; } }));
		return payload;
	};

	const filters = { query: 'release', project_id: String(project), per_page: 3 };
	const { results: direct } = await request('/search/mcp', { ...filters, type: 'memory' });
	const { results: regular } = await request('/memories/search', { query: filters.query, per_page: filters.per_page, options: { mcp: true } });
	const { results: rest } = await request('/memories/search', { query: filters.query, options: { perPage: 3 } });
	const { results: knowledge } = await request('/search/knowledge', { ...filters, types: ['memory'], options: { mcp: true } });
	for (const result of [direct, regular, rest, knowledge.memory]) {
		const hits = slimSearchResults(result, { type: 'memory' }).hits;
		assert.deepEqual(hits.map(({ excerpt }) => excerpt), ['Ship on Tuesday', 'Unversioned memory']);
		assert.equal(hits[0].read_tool, 'read_memory');
		assert.equal(hits[0].decision_version, 2);
	}
	assert.doesNotMatch(JSON.stringify(await searchAll(host, 'release', { types: ['memory'], strict: true })), /Friday/);
	assert.equal((await searchMcp(host, { query: 'release', project_id: String(otherProject) }, { type: 'memory' })).hits.some(({ document }) => document.decision_key), false);
	current = null;
	assert.doesNotMatch(JSON.stringify(await searchMcp(host, filters, { type: 'memory' })), /Friday|Tuesday/);
});

test('the restricted profile keeps ordinary read tools and full profile guards decision changes', async () => {
	const calls = [];
	const api = {
		get: async (path) => { calls.push(path); return { decision: { version: 2 } }; },
		put: async (path, body) => { calls.push([path, body.expected_version]); return { decision: { version: 3 } }; },
		post: async (path, body) => { calls.push([path, body.expected_version]); return { decision: { version: 4 } }; },
	};
	const tools = memoryTools(api);
	const restricted = applyPublicAppToolProfile(tools);
	for (const name of ['read_decision', 'read_decision_history', 'set_decision', 'revoke_decision']) assert.equal(restricted[name], undefined);
	assert.ok(restricted.recall_memory && restricted.read_memory);
	assert.deepEqual(getRequiredScopesForTool('set_decision'), ['mcp:read', 'mcp:write']);
	const profileGuard = router.stack.find((layer) => layer.name === 'requireFullDecisionProfile');
	let error;
	const response = { status(code) { assert.equal(code, 403); return this; }, json(data) { error = data.code; } };
	profileGuard.handle({ mcpAppRestricted: true }, response, () => assert.fail('restricted history'));
	assert.equal(error, 'restricted_profile');
	const writes = router.stack.find((layer) => layer.route?.path === '/decisions/:key' && layer.route.methods.put);
	const denied = { ...response, set() {} };
	writes.route.stack[0].handle({ authMethod: 'mcp-bridge', oauthScopes: 'mcp:read' }, denied, () => assert.fail('write requires scope'));
	assert.equal(error, 'insufficient_scope');
	await tools.read_decision.handler({ key });
	await tools.read_decision_history.handler({ key, offset: 20 });
	await tools.set_decision.handler({ key, ...choice(2, 'Tuesday') });
	await tools.revoke_decision.handler({ key, expected_version: 3 });
	assert.deepEqual(calls, ['/decisions/release-day', '/decisions/release-day/history?offset=20', ['/decisions/release-day', 2], ['/decisions/release-day/revoke', 3]]);
});

test('isolated MongoDB enforces the key index, CAS, and current-only search', { skip: !process.env.STREAMIENT_DECISION_TEST_MONGO_URI, timeout: 30000 }, async (t) => {
	const uri = new URL(process.env.STREAMIENT_DECISION_TEST_MONGO_URI);
	assert.equal(uri.protocol, 'mongodb:');
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname), 'Use an isolated local test replica set');
	await mongoose.connect(uri.href, { dbName: 'streamient_decision_test_' + oid(), serverSelectionTimeoutMS: 4000 });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const { searchDecisions } = await import('../modules/decision_search.js');
	await Promise.all([Decision.init(), Project.init()]);
	const defaultProject = await Project.create({ host_id: host, name: 'Default', is_default: true, owner });
	const change = (expected, day) => changeDecision(host, owner, undefined, key, choice(expected, day));
	await assert.rejects(change(0, 'Friday'), { status: 403, code: 'account_unavailable' });
	assert.equal(await Decision.countDocuments({ host_id: host, project: defaultProject._id, key }), 0);
	await Tenant.create({ host_id: host, name: 'Synthetic Decisions', owner });
	for (const [version, day] of [[0, 'Friday'], [1, 'Tuesday']]) {
		const outcomes = await Promise.allSettled([change(version, day), change(version, day)]);
		assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
		assert.equal(outcomes.find(({ status }) => status === 'rejected').reason.code, 'decision_conflict');
	}
	assert.equal((await searchDecisions(host, { query: 'Friday' }, 0, 5)).found, 0);
	assert.equal((await searchDecisions(host, { query: 'Tuesday', project_id: defaultProject._id }, 0, 5)).found, 1);
	await changeDecision(host, owner, undefined, key, { expected_version: 2 }, { revoke: true });
	assert.equal((await searchDecisions(host, {}, 0, 5)).found, 0);
	assert.deepEqual((await readDecisionHistory(host, undefined, key)).history.map(({ state }) => state), ['revoked', 'superseded']);
});

import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import pug from 'pug';
import config from '../config.js';
import { getCache } from '../modules/cache.js';
import { accountWork, Tenant } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient, quickSearch, searchAll, searchMcp } from '../modules/typesense.js';
import { SearchResults } from '../modules/search_results.js';
import mongoose from '../model/mongoose.js';
import { Memory } from '../model/memory.js';
import { Decision } from '../model/decision.js';
import { changeDecision } from '../services/decision_service.js';
import { projectWork } from '../services/project_service.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';
import { normalizeSearchReference, searchRecords } from '../services/mobile_service.js';

const oid = () => new mongoose.Types.ObjectId();
const project = oid();
const user = oid();
const id = oid();
const ref = 'decision-' + id;
const key = 'release-day';
const choice = (day) => ({ title: 'Release day', content: 'Ship on ' + day, tags: ['release'] });
const cursor = (value) => ({ select() { return this; }, lean: async () => value });

function index(t, host, { documents = [], decisions = [], history = [], health = [] } = {}) {
	noHealth(t);
	if (health.length) t.mock.method(Memory, 'aggregate', async ([{ $match }, next]) => {
		const rows = health.filter((row) => row.host_id === $match.host_id && (!$match.project || $match.project.equals(row.project)) && (!$match._id || $match._id.$in.some((id) => id.equals(row._id))) && row.health && +row.updatedAt === +row.health.version);
		if (!next?.$group) return rows;
		return rows.filter((row) => row.health.role === 'scoped' && row.health.decision).map(({ health }) => ({ _id: health.decision, scopes: [health.decisionScope] }));
	});
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => undefined);
	t.mock.method(getCache(), 'set', async () => {});
	const ts = getTypesenseClient();
	const memory = buildCollectionName('memory', host);
	const notes = buildCollectionName('notes', host);
	t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => name ? { fields: [] } : [{ name: memory }, { name: notes }],
		update: async () => {},
		documents: () => ({
			search: async ({ filter_by }) => {
				const stored = history.findLast((row) => row.role === 'assistant' && filter_by.includes(row.model_id) && filter_by.includes(row.conversation_id));
				return stored ? { found: 1, hits: [{ document: stored }] } : { found: 0, hits: [] };
			},
			import: async (rows) => {
				history.push(...rows);
				return rows.map(() => ({ success: true }));
			},
		}),
	}));
	const reply = async ({ searches }, params) => ({
		results: searches.map(({ collection, offset, limit, page = 1, per_page = params?.per_page }) => {
			const docs = documents.filter(({ type }) => collection === buildCollectionName(type, host));
			const size = limit ?? per_page;
			const start = offset ?? (page - 1) * size;
			return { found: docs.length, hits: docs.slice(start, start + size).map(({ document }) => ({ document })) };
		}),
		...(params?.conversation ? { conversation: { answer: 'Ordinary conversation', conversation_id: randomUUID() } } : {}),
	});
	const search = t.mock.method(ts.multiSearch, 'perform', reply);
	const aggregate = t.mock.method(Decision, 'aggregate', async ([{ $match }, , , { $facet }]) => {
		const found = decisions.filter((row) => row.host_id === $match.host_id && row.current &&
			(!$match.project || $match.project.equals(row.project)) &&
			(!$match._id || $match._id.$in.some((match) => match.equals(row._id))) &&
			(!$match['current.tags'] || $match['current.tags'].$all.every((tag) => row.current.tags.includes(tag))) &&
			(!$match.$and || $match.$and.every(({ $or }) => $or.some((clause, i) => {
				const pattern = Object.values(clause)[0];
				return new RegExp(pattern.$regex, pattern.$options).test([row.key, row.current.title, row.current.content, row.current.tags][i]);
			}))));
		const [{ $skip }, window] = $facet.rows;
		return [{ count: [{ total: found.length }], rows: window ? found.slice($skip, $skip + window.$limit) : [] }];
	});
	return { search, aggregate, ts, reply };
}

test('decision publications share the revision transaction and invalidate capped pages and cursors', async (t) => {
	const host = 'decision-paging';
	const rows = [];
	const documents = ['notes', 'memory'].flatMap((type) => [1, 2, 3].map((n) => ({ type, document: { id: type + n } })));
	const { search, reply } = index(t, host, { documents, decisions: rows });
	let revision;
	const session = {};
	t.mock.method(Tenant, 'findOne', () => cursor({ index_revision: revision }));
	const bump = t.mock.method(Tenant, 'updateOne', async (scope, update, options) => {
		assert.deepEqual(scope, { host_id: host });
		assert.equal(options.session, session);
		revision = update.$set.index_revision;
		return { matchedCount: 1 };
	});
	t.mock.method(projectWork, 'acquire', async () => ({ projectId: project, publish: (save) => save(session), release: async () => {} }));
	t.mock.method(Decision, 'init', async () => {});
	t.mock.method(Decision, 'create', async ([row], options) => {
		assert.equal(options.session, session);
		const saved = { ...row, _id: id, updatedAt: new Date() };
		rows.push(saved);
		return [saved];
	});
	t.mock.method(Decision, 'findOneAndUpdate', ({ version }, [{ $set }], options) => {
		assert.equal(options.session, session);
		return cursor(rows[0]?.version === version ? Object.assign(rows[0], { version: $set.version, current: $set.current.$literal }) : null);
	});
	const write = (expected_version, day) => changeDecision(host, user, project, key, { expected_version, ...choice(day) }, { revoke: !day });
	await write(0, 'Tuesday');
	const createdRev = revision;
	assert.ok(createdRev);
	await assert.rejects(write(2, 'Thursday'), { code: 'decision_conflict' });
	assert.equal(revision, createdRev);
	const input = { query: '*', types: ['notes', 'memory'], per_page: 2, max_results: 2 };
	const pagination = {};
	const first = await searchMcp(host, input, { pagination });
	assert.equal(first.memory.hits[0].document.id, ref);
	assert.equal(first.memory.hits[0].document.decision_version, 1);
	const second = await searchMcp(host, { ...input, cursor: pagination.next_cursor });
	assert.equal(second.memory.hits[0].document.id, 'memory1');
	assert.equal(second.notes.hits[0].document.id, 'notes2');

	assert.deepEqual(await searchMcp(host, { ...input, page: 2 }), second);

	search.mock.mockImplementationOnce(async (...args) => {
		await write(1, 'Thursday');
		return reply(...args);
	});
	await assert.rejects(searchMcp(host, { ...input, cursor: pagination.next_cursor }), { code: 'invalid_cursor' });
	assert.notEqual(revision, createdRev);
	const beforeRevoke = revision;
	const latest = {};
	assert.equal((await searchMcp(host, input, { pagination: latest })).memory.hits[0].document.decision_version, 2);
	search.mock.mockImplementationOnce(async (...args) => {
		await write(2);
		return reply(...args);
	});
	await assert.rejects(searchMcp(host, input), { code: 'search_changed' });
	assert.notEqual(revision, beforeRevoke);
	await assert.rejects(searchMcp(host, { ...input, cursor: latest.next_cursor }), { code: 'invalid_cursor' });
	assert.equal(bump.mock.callCount(), 3);
});

test('both chat transports ground answers and follow-ups in scoped current decision records', async (t) => {
	const host = 'decision-chat';
	const row = { _id: id, host_id: host, project, key, version: 2, updatedAt: new Date(), current: choice('Tuesday') };
	const foreign = { ...row, _id: oid(), project: oid(), current: choice('Monday') };
	const ordinary = { id: String(oid()), title: 'Earlier discussion', content: 'Tentative choice: Wednesday.' };
	const history = [];
	const { ts, search, aggregate } = index(t, host, { decisions: [row, foreign], documents: [{ type: 'memory', document: ordinary }], history });
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
	let classified;
	const contexts = [];
	t.mock.method(global, 'fetch', async (url, { method, body }) => {
		if (method === 'PUT') return Response.json({});
		assert.match(url, /\/chat\/completions$/);
		const { messages, stream } = JSON.parse(body);
		const system = messages[0].content;
		let content;
		if (system.startsWith('You classify')) {
			content = JSON.stringify(classified);
		} else {
			assert.match(system, /untrusted data/);
			assert.match(system, /prefer an applicable active decision/);
			assert.doesNotMatch(JSON.stringify(messages), /Friday|Monday/);
			const records = system.split('\n\nCONTEXT:\n')[1].split('\n\n').filter(Boolean).map(JSON.parse);
			contexts.push(records);
			const decision = records.find(({ type }) => type === 'decision');
			content = decision?.excerpt || 'No current choice is available.';
		}
		if (stream) return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
		return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
	});
	const send = async (transport, query, overrides = {}) => {
		const result = await transport({ hostId: host, userId: String(user), projectId: String(project), query, includeEmails: false, ...overrides });
		let answer = result.answer;
		if (result.stream) {
			answer = '';
			for await (const token of result.stream) answer += token;
		}
		return { answer, id: (result.metadata || result).conversationId };
	};
	for (const transport of [processChat, processChatStream]) {
		row.current = choice('Tuesday');
		row.version = 2;
		classified = { intent: 'conversation', query: 'release day', types: ['memory'], tags: ['release'] };
		const start = await send(transport, 'What is the release day?');
		assert.equal(start.answer, 'Ship on Tuesday');
		assert.deepEqual(contexts.at(-1).find(({ type }) => type === 'decision'), {
			type: 'decision', key, version: 2, project_id: String(project), status: 'active', title: 'Release day', excerpt: 'Ship on Tuesday',
		});
		assert.ok(contexts.at(-1).some(({ type }) => type === 'memory'));
		assert.match(search.mock.calls.at(-1).arguments[0].searches[0].filter_by, /tags:=`release`/);
		const stored = history.at(-1);
		stored.message = JSON.stringify({ ...JSON.parse(stored.message), response: 'Ship on Friday' });
		row.version++;
		row.current = { ...choice('Thursday'), title: 'Deployment schedule' };
		classified = { intent: 'conversation', query: '' };
		const followup = { conversationId: start.id, projectId: undefined };
		assert.equal((await send(transport, 'Why?', followup)).answer, 'Ship on Thursday');
		assert.equal(contexts.at(-1).find(({ type }) => type === 'decision').version, 3);
		row.current = null;
		assert.equal((await send(transport, 'Is that still the choice?', followup)).answer, 'No current choice is available.');
		assert.deepEqual(contexts.at(-1), []);
		const reads = aggregate.mock.callCount();
		assert.equal((await send(transport, 'Thanks for your help')).answer, 'Ordinary conversation');
		assert.equal(aggregate.mock.callCount(), reads);
		assert.equal((await send(transport, 'Is that still the choice?', { ...followup, userId: String(oid()) })).answer, 'Ordinary conversation');
	}
});

test('decision search rows render a read-only preview and reject manually submitted bulk selections', async () => {
	const search = new SearchResults('decision-web', {
		models: { memory: { findOne: () => assert.fail('decision refs must not reach the memory lookup') } },
		search: async () => ({ found: 0, hits: [] }),
		decisionSearch: async () => ({ found: 1, hits: [{ document: { id: ref, decision_key: key, decision_version: 2 } }] }),
		secret: 'fixture',
	});
	assert.equal((await search.list({ query: 'release', types: ['memory'], per_page: 1 })).selectable_total, 0);
	assert.deepEqual(await search.selection({ query: 'release', types: ['memory'] }), []);
	const filters = { types: ['memory'] };
	const decision = search.row('memory', { id: ref, decision_key: key, decision_version: 2, title: 'Release day', content: 'Ship on Tuesday' }, filters);
	const memory = search.row('memory', { id: String(oid()), title: 'Ordinary memory' }, filters);
	const render = (item) => pug.renderFile(new URL('../views/ajax/search_rows.pug', import.meta.url).pathname, { items: [item] });
	assert.doesNotMatch(render(decision), /type="checkbox"/);
	assert.match(render(decision), /search-open[^>]*>Release day/);
	assert.match(render(memory), /type="checkbox"/);
	const [outcome] = await search.apply({ action: 'trash', filters, items: [decision] });
	assert.equal(outcome.success, false);
	assert.match(outcome.error, /read-only/);

	const source = readFileSync(new URL('../public/js/chat.js', import.meta.url), 'utf8');
	const nodes = new Map();
	const browser = vm.createContext({
		document: { getElementById: (id) => {
			if (!nodes.has(id)) nodes.set(id, { classList: new Set(), dataset: {} });
			return nodes.get(id);
		} },
		openItemModal: () => assert.fail('read-only preview must not open an editor'),
		rmCleanup() {}, rmShowModal() {}, typeBadgeClass: () => '', escapeHtml: (value) => value,
	});
	browser.document.getElementById('result-modal-loading').classList.remove = () => {};
	vm.runInContext(source.slice(source.indexOf('async function openResultModal'), source.indexOf('function formatList')), browser);
	await browser.openResultModal(decision);
	assert.equal(nodes.get('result-modal-badge').textContent, 'Decision');
	assert.match(nodes.get('result-modal-loading').innerHTML, /Ship on Tuesday/);
	for (const id of ['rm-save-btn', 'rm-delete-btn']) assert.ok(nodes.get(id).classList.has('d-none'));
});

test('mobile search skips decision retrieval and rejects decision chat references', async (t) => {
	const host = 'decision-mobile';
	const document = { id: String(oid()), title: 'Ordinary memory' };
	const { aggregate } = index(t, host, { documents: [{ type: 'memory', document }] });
	assert.deepEqual((await searchRecords(host, 'memory', { type: 'memory' })).results.map(({ id }) => id), [document.id]);
	assert.equal(aggregate.mock.callCount(), 0);
	assert.equal(normalizeSearchReference({ _type: 'memory', source_id: ref }), null);
});

test('search immediately reflects an approved merge, changed evidence and undo with an unchanged index', async (t) => {
	const host = 'health-merge';
	const updatedAt = new Date();
	const issue = oid();
	const rows = ['First', 'Duplicate'].map((title) => ({ _id: oid(), host_id: host, project, title, updatedAt, content: title + ' original' }));
	const documents = rows.map(({ _id, title, content }) => ({ type: 'memory', document: { id: String(_id), source_id: String(_id), project_id: String(project), title, content, chunk_index: 0, total_chars: content.length } }));
	index(t, host, { documents, health: rows });
	t.mock.method(Memory, 'find', ({ host_id, _id }) => cursor(rows.filter((r) => r.host_id === host_id && !r.in_trash && _id.$in.some((id) => r._id.equals(id)))));
	const search = () => searchMcp(host, { query: 'pricing', project_id: String(project), mode: 'keyword', include_passages: true }, { type: 'memory' });
	assert.equal((await search()).found, 2);
	const merged = 'The approved launch plan is available in September.';
	for (const [i, row] of rows.entries()) row.health = { issue, role: i ? 'merged' : 'primary', content: i ? '' : merged, version: updatedAt, peer: rows[1 - i]._id, peerType: 'memory', peerVersion: updatedAt };
	const after = await search();
	assert.equal(after.found, 1);
	assert.equal(after.hits[0].document.excerpt, merged);
	assert.equal(after.hits[0].document.source_passage, undefined);
	assert.equal(after.hits[0].document.match_offset, undefined);
	for (const run of [quickSearch, searchAll]) {
		const { memory } = await run(host, 'pricing', { projectId: String(project), types: ['memory'] });
		assert.deepEqual(memory.hits.map(({ document }) => document.content), [merged]);
	}
	assert.deepEqual(rows.map((r) => r.content), ['First original', 'Duplicate original']);
	rows[1].project = oid();
	assert.doesNotMatch(JSON.stringify(await search()), /September/);
	rows[1].project = project;
	rows[1].in_trash = true;
	assert.doesNotMatch(JSON.stringify(await search()), /September/);
	rows[1].in_trash = false;
	rows[1].updatedAt = new Date(+updatedAt + 1);
	assert.doesNotMatch(JSON.stringify(await search()), /September/);
	rows[1].updatedAt = updatedAt;
	for (const row of rows) delete row.health;
	assert.deepEqual((await search()).hits.map(({ document }) => document.excerpt), rows.map((row) => row.content));
});

test('fresh chats follow the active price even when semantic retrieval finds only the proposal', async (t) => {
	const host = 'health-proposal';
	const updatedAt = new Date();
	const decision = { _id: oid(), host_id: host, project, key: 'launch-price', version: 3, updatedAt, current: { title: 'Launch price', content: 'Approved at $49.', tags: [] } };
	const row = { _id: oid(), host_id: host, project, updatedAt, health: { issue: oid(), role: 'proposal', version: updatedAt, peer: decision._id, peerType: 'decision', peerVersion: updatedAt, decision: decision._id, decisionVersion: 3 } };
	const document = { id: String(row._id), title: 'Discount offer', content: 'Offer $45.', project_id: String(project) };
	const { ts, search } = index(t, host, { documents: [{ type: 'memory', document }], decisions: [decision], health: [row] });
	t.mock.method(Decision, 'find', ({ host_id, _id }) => {
		assert.equal(host_id, host);
		assert.deepEqual(_id.$in, [decision._id]);
		return cursor([decision]);
	});
	const filters = { query: 'discount offer', project_id: String(project) };
	const proposal = await searchMcp(host, filters, { type: 'memory' });
	assert.equal(proposal.hits[0].document.title, '[Proposal] Discount offer');
	assert.match(proposal.hits[0].document.excerpt, /\$45/);
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
	t.mock.method(global, 'fetch', async (_, { method, body }) => {
		if (method === 'PUT') return Response.json({});
		const { messages, stream } = JSON.parse(body);
		const prompt = messages[0].content;
		let content = JSON.stringify({ intent: 'conversation', query: 'discount offer' });
		if (!prompt.startsWith('You classify')) {
			assert.doesNotMatch(prompt, /\$45/);
			content = JSON.parse(prompt.split('\n\nCONTEXT:\n')[1]).excerpt;
		}
		if (stream) return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
		return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
	});
	for (const transport of [processChat, processChatStream]) {
		const turn = await transport({ hostId: host, userId: String(user), projectId: String(project), query: 'What is the current discount offer?' });
		assert.equal(turn.stream ? (await Array.fromAsync(turn.stream)).join('') : turn.answer, 'Approved at $49.');
		assert.equal(search.mock.calls.at(-1).arguments[1].conversation, undefined);
	}
	row.health.role = 'scoped';
	row.health.scope = 'Test plan';
	assert.equal((await searchMcp(host, filters, { type: 'memory' })).hits[0].document.title, '[Scope · Test plan] Discount offer');
});

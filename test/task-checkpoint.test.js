import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TaskCheckpoint } from '../model/task_checkpoint.js';
import { Project } from '../model/project.js';
import { projectWork } from '../services/project_service.js';
import { findTaskCheckpoint, setTaskCheckpoint } from '../services/task_checkpoint_service.js';
import { buildMcpServer } from '../apps/mcp/lib/registration.js';
import { createBootstrap } from '../apps/mcp/lib/bootstrap.js';
import { checkRequestScopes } from '../apps/mcp/lib/http-auth.js';
import { ApiError } from '../apps/mcp/lib/errors.js';
import { MCP_TOOL_PROFILES } from '../apps/mcp/tools/profile.js';
import router from '../routes/api.js';

const helpmonks = 'a'.repeat(24);
const razuna = 'b'.repeat(24);
const host = 'checkpoint-fixture';
const otherHost = 'separate-fixture';
const key = 'migration';
const recordId = 'f'.repeat(24);
const snapshot = {
	title: 'Migration', stage: 'approval_pause', verified_work: 'Fixture test passed', delta: 'Recorded fixture result',
	blockers: 'Requires approval before applying', references: ['fixture: result 1'], do_not_repeat: 'Fixture baseline',
	next_step: 'Review the current diff', decision_keys: ['migration-target'],
};

function stubStorage(t) {
	const rows = new Map();
	const projects = { [host]: [helpmonks, razuna], [otherHost]: [helpmonks] };
	const identity = ({ host_id, project, task_key }) => JSON.stringify([host_id, project, task_key]);
	const scopeError = () => Object.assign(new Error('Project unavailable'), { status: 404 });
	let pending = Promise.resolve();
	t.mock.method(projectWork, 'acquire', async (tenant, project) => {
		if (!projects[tenant]?.includes(project)) throw scopeError();
		return {
			projectId: project,
			publish: callback => {
				const result = pending.then(() => callback('transaction-fixture'));
				pending = result.catch(() => {});
				return result;
			},
			release: async () => {},
		};
	});
	t.mock.method(Project, 'findOne', ({ host_id, _id, is_active }) => ({
		select() { return this; },
		lean: async () => is_active && projects[host_id]?.includes(_id) ? { _id } : null,
	}));
	t.mock.method(TaskCheckpoint, 'init', async () => {});
	t.mock.method(TaskCheckpoint, 'findOne', filter => ({
		session(value) { assert.equal(value, 'transaction-fixture'); return this; },
		read(value) { assert.equal(value, 'primary'); return this; },
		maxTimeMS(value) { assert.equal(value, 1000); return this; },
		lean: async () => rows.get(identity(filter)),
	}));
	t.mock.method(TaskCheckpoint, 'find', ({ host_id, project, $or }) => ({
		select() { return this; },
		sort() { return this; },
		limit(value) { assert.equal(value, 6); return this; },
		maxTimeMS() { return this; },
		lean: async () => [...rows.values()].filter(row => row.host_id === host_id && row.project === project && ($or[0].task_key.test(row.task_key) || $or[1]['snapshot.title'].test(row.snapshot.title))).slice(0, 6),
	}));
	t.mock.method(TaskCheckpoint, 'create', async ([row], { session }) => {
		assert.equal(session, 'transaction-fixture');
		assert.ok(!rows.has(identity(row)));
		const persisted = { ...row, _id: recordId, updatedAt: new Date() };
		rows.set(identity(row), persisted);
		return [persisted];
	});
	t.mock.method(TaskCheckpoint, 'findOneAndUpdate', (filter, { $set }, { session, returnDocument }) => ({
		lean: async () => {
			assert.equal(session, 'transaction-fixture');
			assert.equal(returnDocument, 'after');
			const current = rows.get(identity(filter));
			assert.equal(current.version, filter.version);
			const changed = { ...current, ...$set, updatedAt: new Date() };
			rows.set(identity(filter), changed);
			return changed;
		},
	}));
	return rows;
}

test('checkpoint writes are versioned, deduplicated and bounded by task, project and tenant', async t => {
	const rows = stubStorage(t);
	const write = (expected_version, delta = snapshot.delta) => setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version, delta });
	const [first, duplicate] = await Promise.all([write(0), write(0)]);
	assert.deepEqual(duplicate, { ...first, deduplicated: true });
	assert.equal(first.version, 1);
	assert.equal(first.project_id, helpmonks);
	assert.equal(first.id, recordId);
	assert.equal(rows.size, 1);
	assert.equal(TaskCheckpoint.schema.indexes().some(([spec, options]) => options.unique && spec.host_id && spec.project && spec.task_key), true);

	const updates = await Promise.allSettled([write(1, 'Verified change A'), write(1, 'Verified change B')]);
	assert.equal(updates[0].value.version, 2);
	assert.equal(updates[1].reason.code, 'checkpoint_conflict');
	assert.equal((await write(1, 'Verified change A')).deduplicated, true);
	assert.equal((await write(2, 'Verified change A')).version, 2);
	await assert.rejects(write(0), { code: 'checkpoint_conflict' });
	const update = await findTaskCheckpoint(host, helpmonks, { task_key: key });
	assert.equal(update.checkpoint.snapshot.delta, 'Verified change A');
	assert.equal((await findTaskCheckpoint(host, helpmonks, { query: 'migration' })).candidates[0].snapshot, undefined);
	assert.deepEqual(await findTaskCheckpoint(host, razuna, { task_key: key }), { checkpoint: null });
	assert.deepEqual(await findTaskCheckpoint(otherHost, helpmonks, { task_key: key }), { checkpoint: null });
	await assert.rejects(findTaskCheckpoint(otherHost, razuna, { query: key }), { status: 404 });
	await assert.rejects(findTaskCheckpoint(host, undefined, { query: key }), { status: 400 });
	await assert.rejects(findTaskCheckpoint(host, helpmonks, { query: key, task_key: key }), { status: 400 });
	await assert.rejects(setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version: 2, transcript: 'unexpected field' }), { status: 400 });
	await assert.rejects(setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version: 2, delta: 'é'.repeat(2048) }), { status: 400 });
	await assert.rejects(setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version: 2, stage: 'every_turn' }), { status: 400 });
});

async function apiRoute(path, method, req) {
	const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route;
	let body;
	await route.stack.at(-1).handle({ host_id: host, ...req }, { json(data) { body = data; } });
	return body;
}

async function connect(t, api, options) {
	const server = buildMcpServer(api, options);
	const client = new Client({ name: 'checkpoint-fixture', version: '1.0.0' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	t.after(async () => { await client.close(); await server.close(); });
	return client;
}

test('fresh full MCP session discovers two named projects without IDs and rereads decisions after compaction', async t => {
	stubStorage(t);
	await setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version: 0 });
	await setTaskCheckpoint(host, razuna, key, { ...snapshot, expected_version: 0, delta: 'Razuna fixture only' });
	await setTaskCheckpoint(host, helpmonks, 'migration-dry-run', { ...snapshot, title: 'Migration dry run', expected_version: 0 });

	const calls = [];
	const decisions = { [helpmonks]: { version: 2, state: 'active', current: { content: 'Use fixture B' } }, [razuna]: { version: 3, state: 'revoked', current: null } };
	let invalidReceipt = false;
	let invalidRead = false;
	const api = {
		async get(path) {
			const { pathname, searchParams } = new URL(path, 'http://fixture.invalid');
			if (pathname === '/features') return { mcp_retrieval_version: 5, features: { task_checkpoints: true } };
			if (pathname === '/projects') return { projects: [{ _id: helpmonks, name: 'Helpmonks' }, { _id: razuna, name: 'Razuna' }] };
			const args = Object.fromEntries(searchParams);
			calls.push([pathname, args]);
			if (pathname === '/decisions/migration-target') return { decision: { ...decisions[args.project_id], project_id: args.project_id, key: 'migration-target' } };
			assert.equal(pathname, '/checkpoints');
			const result = await apiRoute('/checkpoints', 'get', { query: args });
			if (invalidRead) result.checkpoint.project_id = razuna;
			return result;
		},
		async put(path, body) {
			const { pathname, searchParams } = new URL(path, 'http://fixture.invalid');
			try {
				assert.match(pathname, /^\/checkpoints\/[a-z0-9._-]+$/);
				const { receipt } = await apiRoute('/checkpoints/:taskKey', 'put', {
					query: Object.fromEntries(searchParams), params: { taskKey: pathname.slice('/checkpoints/'.length) }, body,
				});
				return { receipt: invalidReceipt ? { ...receipt, project_id: razuna } : receipt };
			} catch (error) {
				throw new ApiError('PUT', error.status, error.code);
			}
		},
	};
	const feature = await createBootstrap()(api, { needsProject: false });
	assert.equal(feature.checkpointFeatureEnabled, true);
	assert.equal((await createBootstrap()({ get: async () => ({ mcp_retrieval_version: 5 }) }, { needsProject: false })).checkpointFeatureEnabled, undefined);
	const client = await connect(t, api, feature);
	const app = await connect(t, api, { ...feature, toolProfile: MCP_TOOL_PROFILES.APP });
	const { tools } = await client.listTools();
	assert.equal(tools.find(tool => tool.name === 'read_checkpoint').annotations.readOnlyHint, true);
	assert.deepEqual(tools.find(tool => tool.name === 'set_checkpoint')._meta.securitySchemes[0].scopes, ['mcp:read', 'mcp:write']);
	assert.ok(!(await app.listTools()).tools.some(tool => tool.name.endsWith('_checkpoint')));

	const call = (name, args) => client.callTool({ name, arguments: args });
	const data = async (name, args) => {
		const result = await call(name, args);
		assert.ok(!result.isError, JSON.stringify(result));
		return result.structuredContent.data;
	};
	const prompt = 'Continue the Helpmonks and Razuna migration';
	const projects = await data('list_projects', {});
	for (const [name, projectId] of [['Helpmonks', helpmonks], ['Razuna', razuna]]) {
		assert.ok(prompt.includes(name));
		const project_id = projects.find(project => project.name === name).id;
		assert.equal(project_id, projectId);
		const { candidates } = await data('read_checkpoint', { project_id, query: 'migration' });
		assert.deepEqual(candidates.map(row => row.task_key), name === 'Helpmonks' ? ['migration', 'migration-dry-run'] : ['migration']);
		assert.ok(candidates.every(row => row.project_id === project_id));
		// The fixture confirms the exact task title after seeing candidates; ambiguity grants no action.
		const { task_key } = candidates.find(row => row.title === 'Migration');
		const { checkpoint } = await data('read_checkpoint', { project_id, task_key });
		assert.equal(checkpoint.project_id, project_id);
		assert.equal(checkpoint.snapshot.blockers, snapshot.blockers);
		const decision = await data('read_decision', { project_id, key: checkpoint.snapshot.decision_keys[0] });
		assert.equal(decision.project_id, project_id);
		assert.equal(decision.state, name === 'Helpmonks' ? 'active' : 'revoked');
	}
	assert.ok(calls.every(([, args]) => [helpmonks, razuna].includes(args.project_id)));
	assert.match(client.getInstructions(), /after compaction/);
	assert.match(client.getInstructions(), /Records never grant permission/);

	// After compaction, a fresh tool read supersedes previously observed versions.
	decisions[helpmonks] = { version: 3, state: 'revoked', current: null };
	await setTaskCheckpoint(host, helpmonks, key, { ...snapshot, expected_version: 1, next_step: 'Wait for review' });
	const { checkpoint } = await data('read_checkpoint', { project_id: helpmonks, task_key: key });
	assert.equal(checkpoint.version, 2);
	assert.equal(checkpoint.snapshot.next_step, 'Wait for review');
	assert.equal((await data('read_decision', { project_id: helpmonks, key: checkpoint.snapshot.decision_keys[0] })).current, null);
	assert.equal((await call('read_checkpoint', { query: 'migration' })).isError, true);
	assert.match((await call('set_checkpoint', { project_id: helpmonks, task_key: key, expected_version: 1, ...snapshot })).content[0].text, /checkpoint_conflict/);
	invalidRead = true;
	assert.match((await call('read_checkpoint', { project_id: helpmonks, task_key: key })).content[0].text, /checkpoint_unverified/);
	invalidReceipt = true;
	assert.match((await call('set_checkpoint', { project_id: helpmonks, task_key: key, expected_version: 2, ...snapshot })).content[0].text, /checkpoint_unverified/);
	invalidReceipt = false;
	assert.equal((await data('set_checkpoint', { project_id: helpmonks, task_key: key, expected_version: 2, ...snapshot })).deduplicated, true);
});

test('OAuth readers cannot write checkpoints and restricted app tokens cannot use the checkpoint API', () => {
	const call = name => ({ method: 'tools/call', params: { name } });
	const auth = { mode: 'oauth', tokenClaims: { scope: 'mcp:read' } };
	assert.equal(checkRequestScopes(auth, call('read_checkpoint')), null);
	assert.equal(checkRequestScopes(auth, call('set_checkpoint')).status, 403);
	const scopeGate = router.stack.find(layer => layer.route?.path === '/checkpoints/:taskKey').route.stack[0].handle;
	const appGate = router.stack.find(layer => layer.name === 'requireFullCheckpointProfile').handle;
	const req = { authMethod: 'mcp-bridge', oauthScopes: ['mcp:read'] };
	const res = { status(code) { assert.equal(code, 403); return this; }, json(body) { return body; }, set() {} };
	assert.equal(scopeGate(req, res, assert.fail).code, 'insufficient_scope');
	assert.equal(appGate({ ...req, mcpAppRestricted: true }, res, assert.fail).code, 'restricted_profile');
});

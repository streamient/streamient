import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, beforeEach } from 'node:test';
import mongoose from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Decision } from '../model/decision.js';
import { Project } from '../model/project.js';

const stub = 'data:text/javascript,' + encodeURIComponent(`
	export const fixture = {};
	export const healthEnabled = async () => fixture.paid;
	export const reconcileHealth = async (...args) => fixture.reconciled.push(args);
	export const recordFinding = async (...args) => String(fixture.found.push(args));
	export const searchGraphSimilarity = async (host, queries) => {
		fixture.queries.push(...queries);
		if (fixture.unavailable) return queries.map(() => ({error: new Error('Unavailable')}));
		return queries.map(query => ({result: {hits: fixture.hits[query.type] || []}}));
	};
	export const hasLlmApiKey = async () => true;
	export const nlSearchCompletion = async args => { fixture.calls.push(args); return JSON.stringify(fixture.reply); };
`);
const hook = registerHooks({
	resolve(name, context, next) {
		if (context.parentURL?.endsWith('/memory_health_scan.js') && ['./memory_health_service.js', '../modules/typesense.js', '../modules/llm_client.js'].includes(name)) return { url: stub, shortCircuit: true };
		return next(name, context);
	},
});
const { fixture } = await import(stub);
const { scanProject, scanChanged } = await import('../services/memory_health_scan.js');
hook.deregister();

const host_id = 'workspace';
const project = 'a'.repeat(24);
const scope = { host_id, project };
const req = { host_id, body: { project_id: project }, isHosted: false };
const doc = (id, content, title = 'Release') => ({ _id: id.toString(16).padStart(24, '0'), host_id, project, title, content, updatedAt: new Date(id) });
const note = (id, text_content, title) => ({ ...doc(id, undefined, title), text_content });
const decision = (id, content) => ({ ...doc(id), current: { title: 'Current pricing', content, version: 3 } });

beforeEach(t => {
	Object.assign(fixture, { paid: true, unavailable: false, notes: [], memories: [], decisions: [], calls: [], found: [], reconciled: [], queries: [], hits: {}, reply: [] });
	t.mock.method(Project, 'exists', async scope => scope.host_id === host_id && scope._id === project && scope.is_active);
	t.mock.method(Project, 'distinct', async () => [project]);
	for (const [model, key] of [[Note, 'notes'], [Memory, 'memories'], [Decision, 'decisions']]) {
		t.mock.method(model, 'find', scope => {
			assert.equal(scope.host_id, host_id);
			assert.ok(scope.project === project || scope.project.$in.includes(project));
			if (model === Decision) assert.deepEqual(scope.current, { $ne: null });
			else assert.equal(scope.in_trash, false);
			let rows = fixture[key].filter(row => !scope._id || scope._id.$in.includes(row._id));
			return {
				sort() { return this; },
				select() { return this; },
				limit(n) { rows = rows.slice(0, n); return this; },
				lean: async () => rows,
			};
		});
	}
});

test('preserves the decision and distinguishes proposal, version history, dates and environments', async () => {
	fixture.decisions = [decision(1, 'Unlimited is $49 per month for the first three years.')];
	fixture.notes = [note(2, 'Pro at $15 and Team at $45 per month.', 'New pricing proposal'), note(3, 'Previously Unlimited was priced at $29 per month.', 'Historical price'), note(4, 'Release on Tuesday'), note(5, 'Deploy containers', 'Production')];
	fixture.memories = [doc(6, 'Release on Wednesday'), doc(7, 'Deploy containers', 'Staging'), doc(8, 'Release on Wednesday after the tests')];
	const result = await scanProject(scope, req);
	assert.equal(result.checked, 8);
	assert.deepEqual(result.ids, ['1', '2']);
	const conflict = fixture.found.find(([, , [row]]) => row.type === 'decision');
	assert.equal(conflict[2][0].current.version, 3);
	assert.equal(conflict[3].type, 'conflict');
	assert.match(conflict[3].explanation, /proposed/);
	assert.match(conflict[3].excerpts[1], /\$45/);
	assert.ok(fixture.found.some(([, , , row]) => row.excerpts.some(text => text.includes('Tuesday'))));
	assert.equal(fixture.calls.length, 0);
});

test('deduplicates repeated pairs and preserves both checkout restrictions in the preview', async () => {
	fixture.notes = [note(1, 'Use the dedicated Razuna repository.'), note(2, '  Keep  a   local backup. ')];
	fixture.memories = [doc(3, 'Never use the Helpmonks checkout for Razuna.'), doc(4, 'keep a local backup')];
	fixture.hits.memory = fixture.memories.map(row => ({ document: { id: row._id }, vector_distance: 0.8 }));
	assert.equal((await scanProject(scope, req)).created, 2);
	assert.ok(fixture.found.every(([, , , row]) => row.type === 'duplicate'));
	assert.ok(fixture.found.some(([, , , row]) => row.suggestion.includes('dedicated Razuna') && row.suggestion.includes('Never use the Helpmonks')));
	assert.equal(fixture.calls.length, 0);
});

test('caps a project at 250 documents and twenty semantic probes per collection', async () => {
	fixture.notes = Array.from({ length: 300 }, (_, i) => note(i + 1, 'Document ' + i, 'Note ' + i));
	assert.equal((await scanProject(scope, req)).checked, 250);
	assert.ok(fixture.queries.length <= 40);
	assert.ok(fixture.queries.every(query => query.project_id === project));
});

test('initial scans use the project budget, skip AI, and retry incomplete similarity lookups', async () => {
	fixture.notes = [note(1, 'Use the Apache server for content')];
	fixture.memories = [doc(2, 'Serve content using Apache'), ...Array.from({ length: 270 }, (_, i) => doc(i + 3, 'Checklist ' + i, 'Item ' + i))];
	fixture.memories[28].content = fixture.memories[27].content;
	fixture.hits.memory = [{ document: { id: fixture.memories[0]._id }, vector_distance: 0.1 }];
	const scan = await scanProject(scope);
	assert.equal(scan.checked, 250);
	assert.equal(scan.created, 1);
	assert.equal(fixture.calls.length, 0);
	assert.ok(fixture.queries.length <= 40);
	fixture.unavailable = true;
	await assert.rejects(scanProject(scope), /Incomplete project similarity search/);
	assert.equal(fixture.found.length, 1);
});

test('accepts only grounded AI evidence and discards action fields and fabricated excerpts', async () => {
	fixture.notes = [note(1, 'Use the Apache server for content')];
	fixture.memories = [doc(2, 'Serve content using Apache')];
	fixture.hits.memory = [{ document: { id: fixture.memories[0]._id }, vector_distance: 0.1 }];
	fixture.reply = [{ index: 0, type: 'duplicate', explanation: 'Both instructions specify Apache for serving content.', excerpts: ['invented evidence', 'Serve content using Apache'], action: 'approve' }];
	assert.equal((await scanProject(scope, req)).created, 0);
	fixture.reply[0].excerpts[0] = 'Use the Apache server';
	assert.equal((await scanProject(scope, req)).created, 1);
	assert.equal(fixture.found[0][3].action, undefined);
	assert.equal(fixture.calls.length, 2);
});

test('incremental checks reconcile first, enforce plan and never invoke AI', async t => {
	Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, value: 1 });
	t.after(() => { delete mongoose.connection.readyState; });
	fixture.decisions = [decision(1, 'Unlimited is $49 per month for the first three years.')];
	const docs = [note(2, 'Pro at $15 and Team at $45 per month.', 'New pricing proposal')];
	fixture.paid = false;
	await scanChanged(host_id, 'notes', docs);
	assert.equal(fixture.reconciled.length, 1);
	assert.equal(fixture.queries.length, 0);
	fixture.paid = true;
	await scanChanged(host_id, 'notes', docs);
	assert.equal(fixture.found.length, 1);
	assert.equal(fixture.calls.length, 0);
});

test('rejects stale, cross-project and trashed search targets before AI or storage', async () => {
	fixture.notes = [note(1, 'Use the Apache server for content')];
	fixture.memories = [{ ...doc(2, 'Serve content using Apache'), project: 'b'.repeat(24) }, { ...doc(3, 'Use the Apache server for content'), in_trash: true }];
	fixture.hits.memory = [...fixture.memories, doc(4)].map(row => ({ document: { id: row._id }, vector_distance: 0.1 }));
	assert.equal((await scanProject(scope, req)).created, 0);
	assert.equal(fixture.calls.length, 0);
	await assert.rejects(scanProject({ ...scope, project: 'b'.repeat(24) }, req), { status: 404 });
});

test('quota denial keeps deterministic findings without a provider call', async t => {
	const { Tenant } = await import('../modules/tenancy.js');
	const { AiUsage } = await import('../model/ai_usage.js');
	t.mock.method(Tenant, 'findOne', () => ({ select: () => ({ lean: async () => ({ plan: 'pro', ai_limit_override: true, limit_ai_workflows_per_day: 3 }) }) }));
	const reservation = t.mock.method(AiUsage.collection, 'findOneAndUpdate', async () => ({ counted_workflows: 3 }));
	fixture.notes = [note(1, 'Use the Apache server for content'), note(3, 'Release on Tuesday')];
	fixture.memories = [doc(2, 'Serve content using Apache'), doc(4, 'Release on Friday')];
	fixture.hits.memory = [{ document: { id: fixture.memories[0]._id }, vector_distance: 0.1 }];
	assert.equal((await scanProject(scope, { ...req, isHosted: true })).created, 1);
	assert.equal(reservation.mock.callCount(), 1);
	assert.equal(fixture.calls.length, 0);
});

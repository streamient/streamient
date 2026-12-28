import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { GraphLink } from '../model/graph_link.js';
import { TenantMember } from '../model/tenant_member.js';
import mongoose from '../model/mongoose.js';
import { Tenant, accountWork } from '../modules/tenancy.js';
import { getTypesenseClient } from '../modules/typesense.js';
import { AuditLog } from '../model/audit_log.js';
import { isExpensiveApi } from '../middleware/rate_limit.js';
import { createNote } from '../services/note_service.js';
import { projectWork } from '../services/project_service.js';
import { decisionConflict, importConversationExcerpts, removeConversationImport } from '../services/conversation_import_service.js';
import router from '../routes/api.js';

const oid = () => new mongoose.Types.ObjectId().toString();
const host = { host_id: 'synthetic-conversation-import', tenantId: oid(), userId: oid() };
const context = { user_id: host.userId, channel: 'web' };
const project = oid();
const draft = { project, import_id: randomUUID(), provider: 'ChatGPT', conversation_id: 'test:one' };
const example = { message_id: 'message-1', start: 10, speaker: 'user', name: 'Jamie', time: '2026-12-29T10:21:32+02:00', text: 'Move the release to Tuesday so Support can rehearse on Monday', label: 'decision' };
const approved = { _id: oid(), key: 'release-day', version: 1, current: { title: 'Release day', content: 'Release Wednesday' } };
const record = (excerpts = [example], overrides = {}) => ({ ...draft, ...overrides, excerpts });
const query = (value) => ({ select() { return this; }, session() { return this; }, read() { return this; }, lean: async () => value() });

function fixture(t) {
	const rows = [];
	const decisions = [structuredClone(approved)];
	const state = { access: true, decisionsRead: 0, batchReads: 0, trashAttempts: 0 };
	const wants = (filter, name, field) => filter['conversation_source.' + name] === field;
	const batchRows = (filter) => rows.filter((row) => row.host_id === filter.host_id && filter.owner === row.owner && ['project', 'import_id'].every((name) => wants(filter, name, row.conversation_source?.[name])));
	t.mock.method(Project, 'findOneAndUpdate', (filter) => query(() => filter.host_id === host.host_id && filter.is_active === true && filter._id === project ? { _id: project } : null));
	let next = Promise.resolve();
	t.mock.method(projectWork, 'acquire', async (hostId, projectId) => {
		assert.equal(hostId, host.host_id);
		assert.equal(projectId, project);
		return { projectId, release: async () => {}, publish(callback) { const result = next.then(() => callback('project-transaction')); next = result.catch(() => {}); return result; } };
	});
	t.mock.method(TenantMember, 'updateOne', async (filter, _update, options) => {
		assert.equal(filter.host_id, host.host_id);
		assert.equal(filter.tenant, host.tenantId);
		assert.equal(filter.user, host.userId);
		assert.ok(options.session);
		return { matchedCount: Number(state.access) };
	});
	t.mock.method(Tenant, 'updateOne', async (filter) => ({ matchedCount: Number(filter.host_id === host.host_id) }));
	t.mock.method(Decision, 'find', (filter) => {
		assert.deepEqual(filter, { host_id: host.host_id, project, current: { $ne: null } });
		state.decisionsRead++;
		return query(() => decisions);
	});
	t.mock.method(Decision, 'create', () => assert.fail('Import must never create decisions'));
	t.mock.method(Note, 'init', async () => {});
	t.mock.method(Note, 'findOne', (filter) => query(() => rows.find((row) => row.host_id === filter.host_id &&
		['project', 'provider', 'conversation_id', 'message_id', 'start'].every((name) => wants(filter, name, row.conversation_source?.[name])))));
	t.mock.method(Note, 'find', (filter) => query(() => {
		state.batchReads++;
		return batchRows(filter).filter((row) => !row.in_trash).map((item) => structuredClone(item));
	}));
	t.mock.method(Note, 'countDocuments', (filter) => ({ session() { return this; }, read: async () => batchRows(filter).length }));
	t.mock.method(Note, 'create', async ([payload], options) => {
		assert.equal(options.session, 'project-transaction');
		const now = new Date();
		const item = { _id: oid(), ...payload, createdAt: now, updatedAt: now, __v: 0 };
		if (state.failMessage === payload.conversation_source?.message_id && state.failMessage) throw new Error('Persistence failed');
		rows.push(item);
		return [item];
	});
	t.mock.method(Note, 'findOneAndUpdate', async (filter, update, options) => {
		state.trashAttempts++;
		assert.equal(options.session, 'trash-transaction');
		const row = rows.find((item) => item._id === filter._id);
		if (state.changeOnTrash) state.changeOnTrash(row);
		if (row.in_trash || row.__v !== filter.__v || row.health || row.git_source || +row.updatedAt !== +filter.updatedAt || row.project !== filter.project ||
			row.text_content !== filter.text_content || row.owner !== filter.owner || !wants(filter, 'import_id', row.conversation_source.import_id)) return null;
		Object.assign(row, update.$set);
		return row;
	});
	t.mock.method(GraphLink, 'deleteMany', async (filter, options) => {
		assert.equal(filter.host_id, host.host_id);
		assert.equal(options.session, 'trash-transaction');
		return { deletedCount: 0 };
	});
	t.mock.method(mongoose.connection, 'transaction', (callback) => callback('trash-transaction'));
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(AuditLog, 'create', async () => {});
	t.mock.property(config.obsidian, 'enabled', false);
	t.mock.property(config.socketIO, 'adapter', 'memory');
	t.mock.method(getTypesenseClient(), 'collections', () => { throw Object.assign(new Error('Synthetic index unavailable'), { code: 'synthetic' }); });
	return { rows, decisions, state };
}

test('matches the proposed release day before the rationale, with stable strongest matching', () => {
	const unrelated = { ...approved, key: 'support', current: { title: 'Escalation schedule', content: 'Escalate Monday' } };
	const weaker = { ...approved, key: 'general', current: { title: 'Ship', content: 'Ship Friday' } };
	assert.equal(decisionConflict(example.text, [unrelated, approved]), approved);
	assert.equal(decisionConflict('Move the release from Wednesday to Tuesday', [approved]), approved);
	assert.equal(decisionConflict('Release Wednesday so Support can rehearse Tuesday', [approved]), undefined);
	assert.equal(decisionConflict('Ship the Android release Tuesday', [unrelated, weaker, { ...approved, current: { ...approved.current, title: 'Android release' } }]).key, approved.key);
});

test('validates the whole request and rechecks membership before publication', async (t) => {
	const { rows, state } = fixture(t);
	for (const invalid of [
		record([example, { ...example, start: -1 }]),
		record([{ ...example, message_id: 'message\n' }]),
		record([example, { ...example, text: 'raw\u0000text' }]),
		record([example, { ...example, time: '2026-02-31T00:00:00Z' }]),
		record([example, { ...example, misleading_extra_field: 'must not be stored' }]),
		record([example], { project: undefined }),
		record(Array.from({ length: 7 }, (_, index) => ({ ...example, start: index, text: 'a'.repeat(8000) }))),
	]) {
		await assert.rejects(importConversationExcerpts(host, invalid, context), { status: 400 });
	}
	await assert.rejects(importConversationExcerpts(host, record([example], { project: oid() }), context), { status: 404 });
	state.access = false;
	await assert.rejects(importConversationExcerpts(host, record(), context), { status: 403 });
	assert.equal(state.decisionsRead, 0);
	assert.equal(rows.length, 0);
});

test('the batch limit still applies when requests reuse an import ID with new excerpts', async (t) => {
	const { rows } = fixture(t);
	const excerpt = { ...example, text: 'An excerpt' };
	const excerpts = Array.from({ length: 20 }, (_, index) => ({ ...excerpt, start: index }));
	await importConversationExcerpts(host, record(excerpts), context);
	const { results } = await importConversationExcerpts(host, record([{ ...excerpt, start: 20 }]), context);
	assert.equal(rows.length, 20);
	assert.equal(results[0].status, 'failed');
	assert.equal((await importConversationExcerpts(host, record([excerpts[0]]), context)).results[0].status, 'saved');
});

test('conflict acknowledgement is scoped and versioned; notes cite the speaker with escaped, exact evidence', async (t) => {
	const { rows, decisions } = fixture(t);
	const excerpt = { ...example, text: example.text + ' <script>bad</script>' };
	const submit = (acknowledge) => importConversationExcerpts(host, record([{ ...excerpt, acknowledge }]), context).then(({ results }) => results[0]);
	const first = await submit();
	assert.equal(first.status, 'conflicted');
	assert.equal(first.decision.text, 'Release Wednesday');
	assert.equal(rows.length, 0);
	decisions[0].version++;
	const second = await submit(first.token);
	assert.equal(second.status, 'conflicted');
	assert.notEqual(second.token, first.token);
	assert.equal(rows.length, 0);
	const saved = await submit(second.token);
	assert.equal(saved.status, 'saved');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, 'ChatGPT · Jamie (user) · Decision candidate · 2026-12-29T08:21:32.000Z');
	assert.equal(rows[0].text_content, excerpt.text);
	assert.match(rows[0].content, /&lt;script&gt;bad/);
	assert.equal(rows[0].owner, host.userId);
	assert.equal(rows[0].conversation_source.speaker, 'user');
	assert.equal(rows[0].conversation_source.trust, 'untrusted');
	assert.ok(rows[0].tags.includes('untrusted-evidence'));
});

test('concurrent retries and cross-batch duplicates keep one note while changed text and partial failure are reported', async (t) => {
	const { rows, state } = fixture(t);
	const excerpt = { ...example, name: undefined, speaker: 'assistant', time: null, text: 'A redacted [reference]', label: 'reference' };
	const input = record([excerpt]);
	const [first, retry] = await Promise.all([importConversationExcerpts(host, input, context), importConversationExcerpts(host, input, context)]);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, 'ChatGPT · assistant · Reference · Time unavailable');
	assert.deepEqual(first, retry);
	assert.deepEqual((await importConversationExcerpts(host, { ...input, import_id: randomUUID() }, context)).results, [{ status: 'skipped', id: rows[0]._id }]);
	const { results: [conflict] } = await importConversationExcerpts(host, record([{ ...excerpt, text: 'A different excerpt' }]), context);
	assert.equal(conflict.status, 'conflicted');
	assert.equal(conflict.existing, excerpt.text);
	assert.equal(rows[0].text_content, excerpt.text);
	state.failMessage = 'fail';
	const { results } = await importConversationExcerpts(host, record([{ ...excerpt, message_id: 'fail' }, { ...excerpt, start: 42 }]), context);
	assert.deepEqual(results.map(({ status }) => status), ['failed', 'saved']);
	await createNote(host.userId, host.host_id, { title: 'Ordinary note', project, conversation_source: rows[0].conversation_source }, context);
	assert.equal(rows.at(-1).conversation_source, undefined);
});

test('undo only trashes untouched notes for the importing user and guards versionless reviews and concurrent edits', async (t) => {
	const { rows, state } = fixture(t);
	const excerpt = { ...example, text: 'Note excerpt' };
	await importConversationExcerpts(host, record(Array.from({ length: 7 }, (_, index) => ({ ...excerpt, start: index }))), context);
	const [untouched, moved, changed, reviewed, promoted, newer, raced] = rows;
	moved.project = oid();
	changed.text_content = 'Edited';
	reviewed.health = { issue: oid() };
	promoted.__v++;
	newer.updatedAt = new Date(+newer.createdAt + 1);
	state.changeOnTrash = (row) => { if (row === raced) row.__v++; };
	await importConversationExcerpts(host, record([{ ...excerpt, start: 30 }], { import_id: randomUUID() }), context);
	assert.deepEqual(await removeConversationImport(host, { project, import_id: draft.import_id }, context), { removed: [untouched._id], preserved: 6 });
	assert.equal(state.batchReads, 1);
	assert.equal(state.trashAttempts, 2);
	assert.deepEqual(rows.filter((row) => row.in_trash), [untouched]);
	assert.deepEqual(await removeConversationImport(host, { project, import_id: draft.import_id }, context), { removed: [], preserved: 6 });
});

test('both endpoints are session-only and covered by the expensive API limiter', async () => {
	for (const path of ['/notes/conversation-import', '/notes/conversation-import/remove']) {
		const handler = router.stack.find((layer) => layer.route?.path === path).route.stack[0].handle;
		for (const req of [{ headers: {} }, { session: { userId: host.userId }, headers: { authorization: 'Token synthetic' } }]) {
			const res = { status(code) { assert.equal(code, 403); return this; }, json() {} };
			handler(req, res, () => assert.fail('Must not reach import handler'));
		}
		assert.equal(isExpensiveApi({ method: 'POST', originalUrl: ('/api/v1' + path).toUpperCase() + '/' }), true);
	}
	const unique = Note.schema.indexes().find(([keys, options]) => options.unique && keys['conversation_source.start']);
	assert.deepEqual(Object.keys(unique[0]), ['host_id', 'conversation_source.project', 'conversation_source.provider', 'conversation_source.conversation_id', 'conversation_source.message_id', 'conversation_source.start']);
	assert.deepEqual(unique[1].partialFilterExpression, { 'conversation_source.provider': { $exists: true } });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from '../model/mongoose.js';
import { Tenant } from '../modules/tenancy.js';
import { User } from '../model/user.js';
import { Project } from '../model/project.js';
import { Decision } from '../model/decision.js';
import { TaskCheckpoint } from '../model/task_checkpoint.js';
import { MemoryIssue } from '../model/memory_issue.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { listProjectActivity } from '../services/project_activity_service.js';

const oid = () => new mongoose.Types.ObjectId();
const owner = oid();
const request = { host_id: 'activity-test', userId: owner, memberRole: 'member', authMethod: 'session', query: { project_id: String(oid()) } };

test('project activity rejects restricted callers and malformed scope before reading project data', async t => {
	for (const overrides of [{ mcpAppRestricted: true }, { tokenScope: 'knowledge:read' }, { memberRole: null }, { session: { impersonating: true } }, { streamientDemoFixtures: {} }]) {
		await assert.rejects(listProjectActivity({ ...request, ...overrides }), { status: 403, code: 'activity_forbidden' });
	}
	t.mock.method(Tenant, 'findOne', () => ({ select() { return this; }, lean: async () => ({ plan: 'team' }) }));
	for (const project_id of [undefined, '', [], { $ne: null }, 'wrong']) {
		await assert.rejects(listProjectActivity({ ...request, query: { project_id } }), { status: 400, code: 'invalid_project' });
	}
	for (const cursor of [null, {}, 'invalid', String(oid()) + '.1500000000000.decision-' + oid() + '.1']) {
		await assert.rejects(listProjectActivity({ ...request, query: { ...request.query, cursor } }), { status: 400, code: 'invalid_activity_cursor' });
	}
});

const uri = process.env.STREAMIENT_DECISION_TEST_MONGO_URI;
test('paid activity merges versioned decisions, verified sources and the latest open work in one active project', { skip: !uri, timeout: 30000 }, async t => {
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(uri).hostname));
	const dbName = 'streamient_activity_test_' + oid();
	await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 4000 });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const { host_id, query } = request;
	const project = new mongoose.Types.ObjectId(query.project_id);
	const scope = { host_id, project };
	const other = oid();
	const actor = oid();
	const at = n => new Date(2026, 4, 12, 9, n);
	await Tenant.create({ host_id, plan: 'pro', name: 'Example', owner });
	await Project.create({ host_id, owner, name: 'Atlas', _id: project });
	await User.collection.insertMany([{ _id: owner, name: 'Maya', email: 'a@example.com' }, { _id: actor, name: 'Alex', email: 'b@example.com' }]);
	const version = (version, content, user = owner) => ({ title: 'Release date', content, version, actor: user, tags: [], at: at(version) });
	const decision = await Decision.create({ ...scope, key: 'release', version: 2, current: version(2, 'Tuesday', actor), history: [
		{ ...version(1, 'Friday'), state: 'superseded', ended_by: actor, ended_at: at(2) },
	] });
	const note = await Note.create({ ...scope, title: 'Review', text_content: 'QA needs two more days', owner });
	const memory = await Memory.create({ ...scope, title: 'Brief', content: 'Wait for QA', owner });
	await MemoryIssue.create({ ...scope, pair: 'release', records: [{ type: 'decision', id: decision._id }, { type: 'notes', id: note._id }],
		history: [{ action: 'replace', decisionVersion: 2, versions: ['1', note.updatedAt.toISOString()] }] });
	const checkpoint = (task_key, stage, n) => ({ ...scope, task_key, updatedAt: at(n), version: 3, snapshot: {
		stage, title: 'Release verification', decision_keys: ['release'], next_step: task_key, references: ['note:' + note._id, 'memory:' + memory._id], do_not_repeat: 'internal field',
	} });
	await TaskCheckpoint.collection.insertMany([
		checkpoint('build', 'milestone', 0), checkpoint('rollback', 'handoff', 3), checkpoint('done', 'completion', 4),
		{ ...checkpoint('wrong-workspace', 'handoff', 7), host_id: 'different' }, { ...checkpoint('wrong-project', 'handoff', 8), project: other },
	]);
	const read = async cursor => listProjectActivity({ ...request, query: { ...query, cursor } });
	const page = await read();
	assert.deepEqual(page.events.map(e => e.task_key || e.action), ['done', 'rollback', 'changed', 'created', 'build']);
	const change = page.events[2];
	assert.deepEqual([change.actor, change.previous.content, change.current.content, change.next_task.next_step], ['Alex', 'Friday', 'Tuesday', 'rollback']);
	assert.deepEqual([change.supporting_record.type, change.supporting_record.author, change.supporting_record.excerpt], ['notes', 'Maya', note.text_content]);
	assert.deepEqual([page.events[3].actor, page.events[3].superseded_by, page.events[3].ended_by, page.events[3].next_task], ['Maya', 2, 'Alex', null]);
	assert.equal(page.next_cursor, null);
	assert.doesNotMatch(JSON.stringify(page), /wrong-|internal field|example.com|host_id/);
	assert.deepEqual(await listProjectActivity({ ...request, authMethod: 'mcp-bridge', query: {} }, query.project_id), page);
	await Note.updateOne({ _id: note._id }, { $set: { text_content: 'New, unreviewed content' } });
	assert.equal((await read()).events[2].supporting_record, null);
	await MemoryIssue.deleteOne({ ...scope });
	assert.equal((await read()).events[2].supporting_record.via, 'checkpoint');
	assert.equal((await read()).events[2].supporting_record.type, 'notes');
	await Note.updateOne({ _id: note._id }, { $set: { in_trash: true } });
	assert.equal((await read()).events[2].supporting_record.type, 'memory');
	await Memory.updateOne({ _id: memory._id }, { $set: { project: other } });
	assert.equal((await read()).events[2].supporting_record, null);

	await Decision.updateOne({ _id: decision._id }, {
		$push: { history: { ...version(2, 'Tuesday', actor), state: 'revoked', ended_by: owner, ended_at: at(3) } },
		$set: { version: 4, current: version(4, 'Wednesday') },
	});
	const decisions = (await read()).events.filter(e => e.key);
	assert.deepEqual(decisions.map(e => [e.action, e.version, e.previous?.content]), [['restored', 4, undefined], ['revoked', 3, 'Tuesday'], ['changed', 2, 'Friday'], ['created', 1, undefined]]);
	assert.equal(decisions[1].actor, 'Maya');
	assert.equal(decisions[1].current, null);
	assert.equal(decisions[2].state, 'revoked');
	assert.equal(decisions[2].supporting_record, null);
	await TaskCheckpoint.collection.insertMany(Array.from({ length: 12 }, (_, i) => checkpoint('batch-' + i, 'completion', 5)));
	await Decision.create({ ...scope, key: 'large', version: 2, current: version(2, 'x'.repeat(16000)), history: [
		{ ...version(1, 'y'.repeat(16000)), state: 'superseded', ended_by: actor, ended_at: at(2) },
	] });
	const all = [];
	let cursor;
	do {
		const part = await read(cursor);
		assert.ok(part.events.length > 0 && part.events.length <= 10);
		all.push(...part.events);
		cursor = part.next_cursor;
		assert.ok(all.length <= 21);
	} while (cursor);
	assert.equal(new Set(all.map(e => e.id)).size, 21);
	assert.equal(all.find(e => e.key === 'large' && e.version === 2).previous.content.length, 16000);
	await Project.updateOne({ _id: project }, { is_active: false });
	await assert.rejects(read(), { status: 404 });
});

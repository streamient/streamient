import { test } from 'node:test';
import { Decision } from '../model/decision.js';
import { TaskCheckpoint } from '../model/task_checkpoint.js';
import assert from 'node:assert/strict';
import { Project } from '../model/project.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { GitRepo } from '../model/git_repo.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { deleteProject, getProjectDeleteState, acquireProjectWrite } from '../services/project_service.js';
import { mockTenantWork } from './helpers/tenant-work.js';

function query(value) { return { select() { return this; }, read() { return this; }, lean: async () => value }; }

test('a checkpoint alone blocks project deletion in both checks', async (t) => {
	const project = { _id: '507f1f77bcf86cd799439011', host_id: 'audit', is_active: true };
	const scope = { project: project._id, host_id: project.host_id };
	for (const Model of [Note, Memory, Url, Email, GitRepo, ObsidianConnection, Decision]) {
		t.mock.method(Model, 'countDocuments', async () => 0);
		t.mock.method(Model, 'findOneAndUpdate', () => query(null));
	}
	t.mock.method(TaskCheckpoint, 'countDocuments', async filter => {
		assert.deepEqual(filter, scope);
		return 1;
	});
	t.mock.method(TaskCheckpoint, 'findOneAndUpdate', filter => {
		assert.deepEqual(filter, scope);
		return query({ _id: 'checkpoint-1' });
	});
	t.mock.method(Project, 'findOne', () => query(project));
	t.mock.method(Project, 'findOneAndUpdate', (filter, update) => query(Object.assign(project, update.$set)));
	const releaseGate = t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));

	await t.test('preview lists the checkpoint blocker', async () => {
		const state = await getProjectDeleteState(scope.host_id, scope.project);
		assert.equal(state.canDelete, false);
		assert.deepEqual(state.blockers, ['task checkpoints']);
	});
	await t.test('deletion refuses and releases the gate', async () => {
		await assert.rejects(deleteProject(scope.host_id, scope.project), /has task checkpoints/);
		assert.equal(project.is_active, true);
		assert.equal(releaseGate.mock.callCount(), 1);
	});
});

test('deleteProject refuses an occupied project using authoritative writes, not a stale count', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	const project = { _id: '507f1f77bcf86cd799439011', host_id: 'audit', is_default: false, is_active: true, async save() { return this; } };
	t.mock.method(Project, 'findOne', () => query(project));
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	t.mock.method(Project, 'findOneAndUpdate', (filter, update) => query({ _id: filter._id, active_work: {}, ...update.$set }));
	t.mock.method(Note, 'findOneAndUpdate', (filter) => query(filter._id?.$nin?.length ? null : { _id: 'note-1' }));
	for (const Model of [Memory, Url, Email, GitRepo, ObsidianConnection, Decision, TaskCheckpoint]) t.mock.method(Model, 'findOneAndUpdate', () => query(null));

	await assert.rejects(deleteProject('audit', project._id), /has notes/);
	assert.equal(project.is_active, true);
});

test('deleteProject deactivates an empty project after gating and draining writers', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	const project = { _id: '507f1f77bcf86cd799439011', host_id: 'audit', is_default: false, is_active: true, async save() { this.is_active = false; return this; } };
	t.mock.method(Project, 'findOne', () => query(project));
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	t.mock.method(Project, 'findOneAndUpdate', (filter, update) => query({ _id: filter._id, active_work: {}, ...update.$set }));
	for (const Model of [Note, Memory, Url, Email, GitRepo, ObsidianConnection, Decision, TaskCheckpoint]) t.mock.method(Model, 'findOneAndUpdate', () => query(null));

	const result = await deleteProject('audit', project._id);
	assert.equal(result._id, project._id);
	assert.equal(result.is_active, false);
});

test('project write leases are gated on active, non-deleting projects', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	const filters = [];
	t.mock.method(Project, 'findOneAndUpdate', (filter) => { filters.push(filter); return query({ _id: 'project-1' }); });
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));

	const { projectId, release } = await acquireProjectWrite('host', 'project-1');
	assert.equal(projectId, 'project-1');
	assert.equal(filters[0].is_active, true);
	assert.equal(filters[0].$or[0]['deletion.requested_at'], null);
	assert.ok(filters[0].$or[1]['deletion.requested_at'].$lte instanceof Date);
	await release();
});

test('a paused writer whose lease expired cannot publish into a deactivated project', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	t.mock.method(Project, 'findOneAndUpdate', (filter) => {
		const hasLease = Object.keys(filter).some((key) => key.startsWith('active_work.'));
		return query(hasLease ? null : { _id: filter._id });
	});
	const { projectId, publish, release } = await acquireProjectWrite('host', 'project-1');
	t.after(() => release());
	assert.equal(projectId, 'project-1');
	let inserted = 0;
	await assert.rejects(publish(async () => { inserted++; }), (err) => err.code === 'project_not_found');
	assert.equal(inserted, 0);
});

test('publish reuses the owning queue transaction for the project fence', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	const session = { owner: 'job-claim' };
	let fenceSession;
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	t.mock.method(Project, 'findOneAndUpdate', (filter, update, options) => {
		if (options?.session) fenceSession = options.session;
		return query({ _id: filter._id });
	});
	const ctx = { withOwnership: async (callback) => callback(session) };
	const { publish, release } = await acquireProjectWrite('host', 'project-1', ctx);
	t.after(() => release());
	let persistedSession;
	await publish(async (s) => { persistedSession = s; return 'ok'; });
	assert.equal(fenceSession, session);
	assert.equal(persistedSession, session);
});

test('deleteProject waits for an active writer lease then deactivates', async (t) => {
	const restore = mockTenantWork(); t.after(restore);
	const project = { _id: '507f1f77bcf86cd799439011', host_id: 'audit', is_default: false, is_active: true, async save() { this.is_active = false; return this; } };
	t.mock.method(Project, 'findOne', () => query(project));
	t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	const future = new Date(Date.now() + 60_000);
	let drainCalls = 0;
	t.mock.method(Project, 'findOneAndUpdate', (filter, update) => {
		if (update?.$inc) {
			drainCalls++;
			return { select() { return this; }, lean: async () => ({ _id: filter._id, active_work: drainCalls === 1 ? { lease: future } : {} }) };
		}
		return query({ _id: filter._id, ...update.$set });
	});
	for (const Model of [Note, Memory, Url, Email, GitRepo, ObsidianConnection, Decision, TaskCheckpoint]) t.mock.method(Model, 'findOneAndUpdate', () => query(null));

	const result = await deleteProject('audit', project._id);
	assert.equal(result._id, project._id);
	assert.equal(result.is_active, false);
	assert.equal(drainCalls, 2);
});

test('an abandoned deletion can be reclaimed and a delayed owner cannot commit or unlock a replacement', async (t) => {
	const project = { _id: 'p', host_id: 'audit', is_active: true, deletion: { requested_at: new Date(Date.now() - 120000) } };
	t.mock.method(Project, 'findOne', () => query(project));
	for (const Model of [Note, Memory, Url, Email, GitRepo, ObsidianConnection, Decision, TaskCheckpoint]) t.mock.method(Model, 'findOneAndUpdate', () => query(null));
	let owner;
	t.mock.method(Project, 'findOneAndUpdate', (filter, update) => {
		if (update.$set?.deletion) {
			assert.ok(project.deletion.requested_at < filter.$or[1]['deletion.requested_at'].$lte);
			owner = update.$set.deletion.owner;
			assert.ok(owner);
		} else if (update.$set?.is_active === false) {
			assert.equal(filter['deletion.owner'], owner);
			assert.ok(filter['deletion.requested_at'].$gt instanceof Date);
			return query(null);
		}
		return query(project);
	});
	const rollback = t.mock.method(Project, 'updateOne', async () => ({ matchedCount: 0 }));
	await assert.rejects(deleteProject('audit', 'p'), { code: 'project_busy' });
	assert.equal(rollback.mock.calls[0].arguments[0]['deletion.owner'], owner);
	assert.equal(project.is_active, true);
});

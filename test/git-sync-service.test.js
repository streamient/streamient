import { beforeEach as beforeProject, afterEach as afterProject } from 'node:test';
import { mockActiveProject } from './helpers/active-project.js';
let restoreProject;
beforeProject(() => { restoreProject = mockActiveProject(); });
afterProject(() => { restoreProject(); });
import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { createGitRepo, deleteGitRepo, syncRepo, backfillGitSyncMode, updateGitRepo, runScheduledSync } from '../services/git_sync_service.js';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { getMongoCoordinator } from '../modules/cache.js';
import { AuditLog } from '../model/audit_log.js';
import { GitRepo } from '../model/git_repo.js';
import { GraphLink } from '../model/graph_link.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';

const exec = promisify(execFile);
const originals = {};

function now(offsetMs = 0) {
	return new Date(Date.now() + offsetMs);
}

function gitDate(date) {
	return new Date(Math.floor(date.getTime() / 1000) * 1000);
}

function oid(value) {
	return {
		value,
		toString() {
			return value;
		},
	};
}

function getValue(obj, key) {
	return key.split('.').reduce((acc, part) => acc?.[part], obj);
}

function setValue(obj, key, value) {
	const parts = key.split('.');
	let target = obj;
	for (const part of parts.slice(0, -1)) {
		target[part] ||= {};
		target = target[part];
	}
	target[parts.at(-1)] = value;
}

function sameValue(actual, expected) {
	if (expected === null) return actual == null;
	if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
	if (actual?.toString && expected?.toString) return actual.toString() === expected.toString();
	return actual === expected;
}

function matches(doc, query) {
	for (const [key, expected] of Object.entries(query)) {
		if (key === '$or') {
			if (!expected.some((candidate) => matches(doc, candidate))) return false;
			continue;
		}

		const actual = getValue(doc, key);
		const isOperatorObject = expected && typeof expected === 'object' && !Array.isArray(expected) && Object.keys(expected).some((part) => part.startsWith('$'));
		if (isOperatorObject) {
			if ('$ne' in expected && sameValue(actual, expected.$ne)) return false;
			if ('$exists' in expected && ((actual !== undefined && actual !== null) !== expected.$exists)) return false;
			continue;
		}

		if (!sameValue(actual, expected)) return false;
	}
	return true;
}

function makeDoc(data) {
	return {
		createdAt: now(),
		updatedAt: now(),
		...data,
		async save() {
			this.updatedAt = now();
			return this;
		},
		toObject() {
			return { ...this };
		},
	};
}

function installModelMocks(state) {
	originals.GitRepo = {
		findOne: GitRepo.findOne,
		findOneAndUpdate: GitRepo.findOneAndUpdate,
		countDocuments: GitRepo.countDocuments,
	};
	originals.Note = {
		findOne: Note.findOne,
		updateOne: Note.updateOne,
		exists: Note.exists,
		find: Note.find,
		create: Note.create,
		findByIdAndUpdate: Note.findByIdAndUpdate,
		findOneAndUpdate: Note.findOneAndUpdate,
		countDocuments: Note.countDocuments,
	};
	originals.Memory = {
		findOne: Memory.findOne,
		updateOne: Memory.updateOne,
		exists: Memory.exists,
		find: Memory.find,
		create: Memory.create,
		findByIdAndUpdate: Memory.findByIdAndUpdate,
		findOneAndUpdate: Memory.findOneAndUpdate,
		countDocuments: Memory.countDocuments,
	};

	GitRepo.findOne = (query) => ({ lean: async () => state.repos.find((repo) => matches(repo, query)) || null });
	GitRepo.findOneAndUpdate = async (query, update) => {
		const repo = state.repos.find((candidate) => matches(candidate, query));
		if (!repo) return null;
		for (const [key, value] of Object.entries(update.$set || {})) setValue(repo, key, value);
		return repo;
	};
	GitRepo.countDocuments = async (query) => state.repos.filter((repo) => matches(repo, query)).length;

	for (const [Model, collection] of [[Note, state.notes], [Memory, state.memories]]) {
		Model.exists = async (query) => collection.some((doc) => matches(doc, query));
		Model.updateOne = async (query, update, options) => {
			assert.equal(options.timestamps, false);
			const doc = collection.find((row) => matches(row, query));
			if (!doc) return { matchedCount: 0 };
			for (const [key, value] of Object.entries(update.$set)) setValue(doc, key, value);
			return { matchedCount: 1 };
		};
		Model.findOne = (query) => ({ lean: async () => collection.find((doc) => matches(doc, query)) || null });
		Model.find = (query) => {
			const result = collection.filter((doc) => matches(doc, query));
			return Object.assign(Promise.resolve(result), { select() { return this; }, lean: async () => result.map((doc) => ({ ...doc, git_source: doc.git_source && { ...doc.git_source } })) });
		};
		Model.countDocuments = async (query) => collection.filter((doc) => matches(doc, query)).length;
		Model.create = async (data, options) => {
			if (Array.isArray(data)) data = data[0];
			if (data.git_source) assert.equal(options.timestamps, false, 'Mongoose otherwise resets updatedAt to createdAt on insert');
			const doc = makeDoc({ _id: oid(`${Model.modelName.toLowerCase()}-${collection.length + 1}`), ...data });
			collection.push(doc);
			return doc;
		};
		Model.findByIdAndUpdate = async (id, update, options = {}) => {
			const doc = collection.find((candidate) => sameValue(candidate._id, id));
			if (!doc) return null;
			for (const [key, value] of Object.entries(update.$set || {})) setValue(doc, key, value);
			if (options.timestamps !== false && !Object.hasOwn(update.$set || {}, 'updatedAt')) doc.updatedAt = now();
			return doc;
		};
		Model.findOneAndUpdate = async (filter, update, options = {}) => {
			const doc = collection.find((candidate) => matches(candidate, filter));
			if (!doc) return null;
			for (const [key, value] of Object.entries(update.$set || {})) setValue(doc, key, value);
			if (options.timestamps !== false && !Object.hasOwn(update.$set || {}, 'updatedAt')) doc.updatedAt = now();
			return doc;
		};
	}
}

function restoreModelMocks() {
	if (!originals.GitRepo) return;
	Object.assign(GitRepo, originals.GitRepo);
	Object.assign(Note, originals.Note);
	Object.assign(Memory, originals.Memory);
}

async function git(cwd, args, env = {}) {
	return exec('git', args, { cwd, env: { ...process.env, ...env } });
}

async function commitAll(cwd, message, date = new Date()) {
	const env = {
		GIT_AUTHOR_DATE: date.toISOString(),
		GIT_COMMITTER_DATE: date.toISOString(),
	};
	await git(cwd, ['add', '.']);
	await git(cwd, ['commit', '-m', message], env);
}

async function createRemoteRepo() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-git-sync-'));
	const bare = path.join(root, 'remote.git');
	const work = path.join(root, 'work');
	await git(root, ['init', '--bare', bare]);
	await git(root, ['init', work]);
	await git(work, ['config', 'user.email', 'author@example.com']);
	await git(work, ['config', 'user.name', 'Author']);
	await git(work, ['branch', '-M', 'main']);
	await git(work, ['remote', 'add', 'origin', bare]);
	fs.writeFileSync(path.join(work, 'seed.txt'), 'seed\n');
	await commitAll(work, 'seed');
	await git(work, ['push', '-u', 'origin', 'main']);
	return { root, bare, work };
}

function makeRepo(remote, overrides = {}) {
	return makeDoc({
		_id: oid(overrides.id || `repo-${Math.random().toString(16).slice(2)}`),
		project: overrides.project || 'project-1',
		owner: oid('user-1'),
		host_id: overrides.hostId || `host-${Math.random().toString(16).slice(2)}`,
		name: overrides.name || 'Repo',
		repo_url: remote.bare,
		branch: 'main',
		auth_token: '',
		sync_interval: 10,
		enabled: true,
		sync_mode: 'read_write',
		notes_path: 'notes',
		memories_path: 'memories',
		sync_path: '/',
		trash_on_delete: true,
		commit_sync_enabled: overrides.commit_sync_enabled ?? true,
		commit_history_days: overrides.commit_history_days || 90,
		last_synced_at: null,
		last_sync_status: null,
		last_sync_error: '',
		sync_runs: [],
		...overrides,
	});
}

function cleanupClone(hostId) {
	fs.rmSync(path.join(process.cwd(), 'assets', 'git-repos', hostId), { recursive: true, force: true });
}

test.afterEach(() => {
	restoreModelMocks();
});

function mockSyncLease(t) {
	const db = mongoose.connection.db;
	mongoose.connection.db ||= { collection: () => ({}) };
	const coordinator = getMongoCoordinator();
	const collection = coordinator.collection;
	t.after(() => { coordinator.collection = collection; mongoose.connection.db = db; });
	coordinator.collection = { updateOne: async () => ({ matchedCount: 1 }) };
	t.mock.method(coordinator, 'acquireLock', async (key) => ({ key, token: 'owner', expiresAt: now(600000) }));
	t.mock.method(coordinator, 'releaseLock', async () => {});
	t.mock.method(AuditLog, 'create', async () => ({}));
	return coordinator;
}

test('updates Git repo from a lean plain-object result', async (t) => {
	mockSyncLease(t);
	const originalFindOneAndUpdate = GitRepo.findOneAndUpdate;
	const originalAuditCreate = AuditLog.create;
	const plainRepo = { _id: 'repo-1', host_id: 'host-1', name: 'Updated', auth_token: 'encrypted-token' };
	let captured = null;
	GitRepo.findOneAndUpdate = async (query, update, options) => {
		captured = { query, update, options };
		return plainRepo;
	};
	AuditLog.create = async () => ({});

	try {
		const result = await updateGitRepo('host-1', 'repo-1', { name: 'Updated' });
		assert.deepEqual(captured, {
			query: { _id: 'repo-1', host_id: 'host-1' },
			update: { $set: { name: 'Updated' } },
			options: { returnDocument: 'after', runValidators: true, session: 'unit-session' },
		});
		assert.deepEqual(result, { ...plainRepo, auth_token: '••••••••' });
	} finally {
		GitRepo.findOneAndUpdate = originalFindOneAndUpdate;
		AuditLog.create = originalAuditCreate;
	}
});

test('imports markdown notes, memories, and recent commit memories', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.mkdirSync(path.join(remote.work, 'memories'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'old.md'), '---\ntitle: Old Note\n---\n\nOld\n');
	await commitAll(remote.work, 'old outside window', now(-120 * 24 * 60 * 60 * 1000));
	fs.writeFileSync(path.join(remote.work, 'notes', 'recent.md'), '---\ntitle: Recent Note\ntags:\n  - alpha\n---\n\nRecent\n');
	fs.writeFileSync(path.join(remote.work, 'memories', 'recent.md'), '---\ntitle: Recent Memory\ntype: memory\n---\n\nRemember this\n');
	const recentCreatedDate = now(-20 * 24 * 60 * 60 * 1000);
	await commitAll(remote.work, 'create recent knowledge files', recentCreatedDate);
	fs.writeFileSync(path.join(remote.work, 'notes', 'recent.md'), '---\ntitle: Recent Note\ntags:\n  - alpha\n---\n\nRecent updated\n');
	const recentUpdatedDate = now(-2 * 24 * 60 * 60 * 1000);
	await commitAll(remote.work, 'update recent note', recentUpdatedDate);
	fs.writeFileSync(path.join(remote.work, 'notes', 'recent.md'), '---\ntitle: Recent Note\ntags:\n  - alpha\n---\n\nRecent updated by sync\n');
	await commitAll(remote.work, 'Streamient sync 2026-05-08T03:49:21.097Z', now(-1 * 24 * 60 * 60 * 1000));
	await git(remote.work, ['push']);

	const repo = makeRepo(remote);
	t.after(() => cleanupClone(repo.host_id));
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);

	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });

	assert.equal(summary.imported_files, 3);
	assert.equal(state.notes.some((note) => note.title === 'Recent Note'), true);
	assert.equal(state.memories.some((memory) => memory.title === 'Recent Memory'), true);
	assert.equal(state.memories.filter((memory) => memory.git_commit?.sha).length >= 1, true);
	assert.match(state.memories.find((memory) => memory.git_commit?.sha).content, /Changed files:/);
	assert.equal(state.notes.find((note) => note.title === 'Recent Note').createdAt.toISOString(), gitDate(recentCreatedDate).toISOString());
	assert.equal(state.notes.find((note) => note.title === 'Recent Note').updatedAt.toISOString(), gitDate(recentUpdatedDate).toISOString());
	assert.equal(state.memories.find((memory) => memory.title === 'Recent Memory').createdAt.toISOString(), gitDate(recentCreatedDate).toISOString());
	assert.equal(state.memories.find((memory) => memory.title === 'Recent Memory').updatedAt.toISOString(), gitDate(recentCreatedDate).toISOString());

	const recentNote = state.notes.find((note) => note.title === 'Recent Note');
	const touched = now(5000);
	recentNote.updatedAt = touched;
	recentNote.is_indexed = true;
	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(recentNote.git_source.updated_at.toISOString(), gitDate(recentUpdatedDate).toISOString());
	assert.equal(recentNote.updatedAt, touched);

	for (const memory of state.memories.filter((candidate) => candidate.git_commit?.sha)) {
		assert.equal(memory.createdAt.toISOString(), memory.git_commit.committed_at.toISOString());
		assert.equal(memory.updatedAt.toISOString(), memory.git_commit.committed_at.toISOString());
	}
});

test('imports new commits incrementally without duplicates', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'a.md'), '---\ntitle: A\n---\n\nA\n');
	await commitAll(remote.work, 'first note', now(-2 * 24 * 60 * 60 * 1000));
	await git(remote.work, ['push']);

	const repo = makeRepo(remote);
	t.after(() => cleanupClone(repo.host_id));
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);

	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	const firstCommitCount = state.memories.filter((memory) => memory.git_commit?.sha).length;
	assert.equal(firstCommitCount >= 1, true);

	fs.writeFileSync(path.join(remote.work, 'notes', 'b.md'), '---\ntitle: B\n---\n\nB\n');
	await commitAll(remote.work, 'backdated second note', now(-120 * 24 * 60 * 60 * 1000));
	await git(remote.work, ['push']);
	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });

	const commitMemories = state.memories.filter((memory) => memory.git_commit?.sha);
	assert.equal(commitMemories.length, firstCommitCount + 1);
	assert.equal(new Set(commitMemories.map((memory) => memory.git_commit.sha)).size, firstCommitCount + 1);

	const tip = (await git(remote.work, ['rev-parse', 'HEAD'])).stdout.trim();
	assert.equal(repo.last_commit_sha, tip);
	assert.equal((await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true })).imported_commits, 0);

	const trashed = commitMemories.find((memory) => memory.git_commit.sha !== tip);
	assert.ok(trashed);
	trashed.in_trash = true;

	await git(remote.work, ['commit', '--amend', '--reset-author', '-m', 'Rewritten tip'], { GIT_AUTHOR_DATE: now().toISOString(), GIT_COMMITTER_DATE: now().toISOString() });
	await git(remote.work, ['push', '--force-with-lease']);
	const rewritten = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(rewritten.imported_commits, 1);
	assert.equal(state.memories.filter((memory) => memory.git_commit?.sha === trashed.git_commit.sha).length, 1);
	assert.notEqual(repo.last_commit_sha, tip);
	assert.equal(repo.last_commit_sha, (await git(remote.work, ['rev-parse', 'HEAD'])).stdout.trim());

	repo.last_commit_sha = '1'.repeat(40);
	assert.equal((await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true })).imported_commits, 0);
	assert.equal(repo.last_commit_sha, (await git(remote.work, ['rev-parse', 'HEAD'])).stdout.trim());
});

test('does not export local-only items when multiple enabled repos share a project', async (t) => {
	const remote = await createRemoteRepo();
	const otherRemote = await createRemoteRepo();
	t.after(() => {
		fs.rmSync(remote.root, { recursive: true, force: true });
		fs.rmSync(otherRemote.root, { recursive: true, force: true });
	});
	const repo = makeRepo(remote, { project: 'shared-project', commit_sync_enabled: false });
	const otherRepo = makeRepo(otherRemote, { project: 'shared-project', commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = {
		repos: [repo, otherRepo],
		notes: [makeDoc({ _id: oid('local-note'), title: 'Local Only', content: '<p>Local</p>', project: oid('shared-project'), owner: oid('user-1'), host_id: repo.host_id, in_trash: false })],
		memories: [],
	};
	otherRepo.host_id = repo.host_id;
	installModelMocks(state);

	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	const tree = await git(remote.bare, ['ls-tree', '-r', '--name-only', 'main']);

	assert.equal(summary.exported_files, 0);
	assert.equal(summary.skipped > 0, true);
	assert.equal(tree.stdout.includes('Local Only.md'), false);
});

test('trashes synced items when their git file is deleted', async (t) => {
	const remove = t.mock.method(GraphLink, 'deleteMany', async () => ({ deletedCount: 0 }));
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'keep.md'), 'Keep\n');
	fs.writeFileSync(path.join(remote.work, 'notes', 'delete-me.md'), '---\ntitle: Delete Me\n---\n\nBody\n');
	await commitAll(remote.work, 'add note');
	await git(remote.work, ['push']);

	const repo = makeRepo(remote, { commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);

	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	fs.rmSync(path.join(remote.work, 'notes', 'delete-me.md'));
	await commitAll(remote.work, 'delete note');
	await git(remote.work, ['push']);
	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });

	assert.equal(summary.trashed_items, 1);
	const deleted = state.notes.find((note) => note.title === 'Delete Me');
	assert.equal(deleted.in_trash, true);
	assert.equal(remove.mock.callCount(), 1);
	assert.equal(remove.mock.calls[0].arguments[0].host_id, repo.host_id);
	assert.deepEqual(remove.mock.calls[0].arguments[0].$or, [{ source_id: { $in: [deleted._id.toString()] } }, { target_id: { $in: [deleted._id.toString()] } }]);
	await git(remote.work, ['restore', '--source=HEAD~1', '--', 'notes/delete-me.md']);
	await commitAll(remote.work, 'recreate note');
	await git(remote.work, ['push']);
	const restored = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(restored.conflicts, 1);
	assert.match(restored.conflict_details[0].reason, /trash/);
	assert.equal(restored.exported_files + restored.imported_files, 0);
	assert.equal(deleted.in_trash, true);
	assert.equal(state.notes.length, 2);
});

test('records conflict and skips overwrite when git and local item both changed', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'conflict.md'), '---\ntitle: Conflict\n---\n\nRemote one\n');
	await commitAll(remote.work, 'add conflict note');
	await git(remote.work, ['push']);

	const repo = makeRepo(remote, { commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);

	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	const note = state.notes[0];
	note.content = '<p>Local edit</p>';
	note.text_content = 'Local edit';
	note.updatedAt = now(5000);
	fs.writeFileSync(path.join(remote.work, 'notes', 'conflict.md'), '---\ntitle: Conflict\n---\n\nRemote two\n');
	await commitAll(remote.work, 'remote conflict edit');
	await git(remote.work, ['push']);

	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });

	assert.equal(summary.conflicts, 1);
	assert.equal(state.notes[0].content, '<p>Local edit</p>');
});

test('read-only repo imports but never exports to git', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'Foo.md'), '---\ntitle: Foo\n---\n\nOriginal remote\n');
	await commitAll(remote.work, 'add foo');
	await git(remote.work, ['push']);

	const repo = makeRepo(remote, { sync_mode: 'read_only', commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = {
		repos: [repo],
		notes: [makeDoc({ _id: oid('local-bar'), title: 'Bar', content: '<p>Bar</p>', text_content: 'Bar', project: repo.project, owner: oid('user-1'), host_id: repo.host_id, in_trash: false })],
		memories: [],
	};
	installModelMocks(state);

	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	const tree = await git(remote.bare, ['ls-tree', '-r', '--name-only', 'main']);

	assert.equal(summary.exported_files, 0);
	assert.equal(tree.stdout.includes('Bar.md'), false);
	// Import direction still works in read-only mode.
	assert.equal(state.notes.some((note) => note.title === 'Foo'), true);
});

test('read-write export never overwrites an existing repo file', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(remote.work, 'notes'), { recursive: true });
	fs.writeFileSync(path.join(remote.work, 'notes', 'Foo.md'), '---\ntitle: Foo\n---\n\nOriginal remote\n');
	await commitAll(remote.work, 'add foo');
	await git(remote.work, ['push']);

	// Single enabled read-write repo + a brand-new local note whose title collides with Foo.md.
	const repo = makeRepo(remote, { commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = {
		repos: [repo],
		notes: [makeDoc({ _id: oid('local-foo'), title: 'Foo', content: '<p>New local body</p>', text_content: 'New local body', project: repo.project, owner: oid('user-1'), host_id: repo.host_id, in_trash: false })],
		memories: [],
	};
	installModelMocks(state);

	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });

	const tree = (await git(remote.bare, ['ls-tree', '-r', '--name-only', 'main'])).stdout;
	assert.equal(tree.includes('notes/Foo.md'), true);
	assert.equal(tree.includes('notes/Foo-2.md'), true);
	// Existing repo file is untouched; the new note lands at a non-colliding path.
	assert.match((await git(remote.bare, ['show', 'main:notes/Foo.md'])).stdout, /Original remote/);
	assert.match((await git(remote.bare, ['show', 'main:notes/Foo-2.md'])).stdout, /New local body/);
});

test('backfillGitSyncMode sets read_write only on repos missing sync_mode', async () => {
	const repos = [{ sync_mode: undefined }, { sync_mode: 'read_only' }, {}];
	const original = GitRepo.updateMany;
	let captured;
	GitRepo.updateMany = async (query, update) => {
		captured = { query, update };
		const matched = repos.filter((r) => r.sync_mode === undefined);
		matched.forEach((r) => Object.assign(r, update.$set));
		return { modifiedCount: matched.length };
	};
	try {
		const result = await backfillGitSyncMode();
		assert.deepEqual(captured.query, { sync_mode: { $exists: false } });
		assert.equal(captured.update.$set.sync_mode, 'read_write');
		assert.equal(result.sync_mode, 2);
		assert.equal(repos[1].sync_mode, 'read_only'); // untouched
	} finally {
		GitRepo.updateMany = original;
	}
});

test('rejects unsafe configuration before creating or updating records', async () => {
	for (const unsafe of ['.hidden', 'folder/.hidden', '../outside', 'notes/../../outside', '/tmp/outside', 'notes\\outside', 'C:/outside', 'notes/./outside', 'bad\0path']) {
		for (const field of ['sync_path', 'notes_path', 'memories_path']) await assert.rejects(updateGitRepo('host-1', 'repo-1', { [field]: unsafe }), /Unsafe Git repository path/);
	}
});

test('unsafe existing Git paths fail before scanning or trashing records', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	const repo = makeRepo(remote, { sync_path: '../outside', commit_sync_enabled: false });
	const note = makeDoc({ _id: oid('retained'), host_id: repo.host_id, git_source: { repo_id: repo._id, file_path: 'missing.md' } });
	installModelMocks({ repos: [repo], notes: [note], memories: [] });
	await assert.rejects(syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true }), /Unsafe Git repository path/);
	assert.equal(note.in_trash, undefined);
});

test('rejects symlink imports and preserves missing linked records', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	const secret = path.join(remote.root, 'secret.md');
	fs.writeFileSync(secret, 'outside secret');
	fs.symlinkSync(secret, path.join(remote.work, 'escape.md'));
	await commitAll(remote.work, 'symlink');
	await git(remote.work, ['push']);
	const repo = makeRepo(remote, { commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const note = makeDoc({ _id: oid('retained'), host_id: repo.host_id, git_source: { repo_id: repo._id, file_path: 'missing.md' } });
	const state = { repos: [repo], notes: [note], memories: [] };
	installModelMocks(state);
	await assert.rejects(syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true }), /Unsafe Git repository symlink/);
	assert.equal(note.in_trash, undefined);
	assert.equal(state.notes.length, 1);
	assert.equal(fs.readFileSync(secret, 'utf8'), 'outside secret');
});

test('rejects traversal in stored export identities without writing or trashing', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	const repo = makeRepo(remote, { commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const note = makeDoc({ _id: oid('unsafe'), host_id: repo.host_id, project: repo.project, title: 'Escape', content: '<p>escape</p>', git_source: { repo_id: repo._id, file_path: '../../outside.md' } });
	installModelMocks({ repos: [repo], notes: [note], memories: [] });
	await assert.rejects(syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true }), /Unsafe Git repository path/);
	assert.equal(note.in_trash, undefined);
	assert.equal(fs.existsSync(path.join(process.cwd(), 'assets', 'git-repos', 'outside.md')), false);
});

test('configuration updates reject existing checkout symlink directories before saving', async (t) => {
	mockSyncLease(t);
	const host = `host-config-${crypto.randomUUID()}`;
	const clone = path.join(process.cwd(), 'assets', 'git-repos', host, 'repo');
	fs.mkdirSync(clone, { recursive: true });
	fs.symlinkSync(os.tmpdir(), path.join(clone, 'unsafe'));
	t.after(() => cleanupClone(host));
	const find = GitRepo.findOne;
	const update = GitRepo.findOneAndUpdate;
	t.after(() => { GitRepo.findOne = find; GitRepo.findOneAndUpdate = update; });
	GitRepo.findOne = () => ({ lean: async () => ({ sync_path: '/', notes_path: 'notes', memories_path: 'memories' }) });
	GitRepo.findOneAndUpdate = () => { throw new Error('unsafe configuration must not save'); };
	await assert.rejects(updateGitRepo(host, 'repo', { notes_path: 'unsafe/notes' }), /Unsafe Git repository symlink/);
	await assert.rejects(updateGitRepo(host, 'repo', { sync_path: 'unsafe' }), /Unsafe Git repository symlink/);
});


test('scheduler recovers crashed in_progress syncs, but leaves a live lock owner alone', async () => {
	const remote = await createRemoteRepo();
	const repo = makeRepo(remote, { last_sync_status: 'in_progress', commit_sync_enabled: false });
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);
	const find = GitRepo.find;
	const auditCreate = AuditLog.create;
	AuditLog.create = async () => ({});
	const db = mongoose.connection.db;
	mongoose.connection.db ||= { collection: () => ({}) };
	const coordinator = getMongoCoordinator();
	const acquire = coordinator.acquireLock;
	const release = coordinator.releaseLock;
	const collection = coordinator.collection;
	let active = true;
	let attempts = 0;
	let releases = 0;
	coordinator.acquireLock = async () => { attempts++; return active ? null : { key: `git-sync:${repo._id}`, token: 'recovered-owner', expiresAt: new Date(Date.now() + 600000) }; };
	coordinator.releaseLock = async () => { releases++; };
	coordinator.collection = { updateOne: async () => ({ matchedCount: 1 }) };
	GitRepo.find = () => ({ lean: async () => state.repos });
	try {
		assert.deepEqual(await runScheduledSync(), { checked: 1, due: 1, synced: 0, failed: 0 });
		assert.equal(repo.last_sync_status, 'in_progress');
		active = false;
		assert.deepEqual(await runScheduledSync(), { checked: 1, due: 1, synced: 1, failed: 0 });
		assert.equal(repo.last_sync_status, 'success');
		assert.equal(attempts, 2);
		assert.equal(releases, 1);
	} finally {
		GitRepo.find = find;
		AuditLog.create = auditCreate;
		coordinator.acquireLock = acquire;
		coordinator.releaseLock = release;
		coordinator.collection = collection;
		mongoose.connection.db = db;
		cleanupClone(repo.host_id);
		fs.rmSync(remote.root, { recursive: true, force: true });
	}
});

for (const sync_path of ['/', 'missing']) test(`empty Markdown tree at ${sync_path} preserves linked notes and memories`, async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	const repo = makeRepo(remote, { sync_path, commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const source = { repo_id: repo._id, file_path: 'missing.md', last_synced_at: now(5000) };
	const note = makeDoc({ _id: oid('note'), host_id: repo.host_id, git_source: { ...source } });
	const memory = makeDoc({ _id: oid('memory'), host_id: repo.host_id, git_source: { ...source } });
	installModelMocks({ repos: [repo], notes: [note], memories: [memory] });
	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(summary.trashed_items, 0);
	assert.equal(summary.conflicts, 2);
	assert.equal(summary.conflict_details.every((item) => /no Markdown files/.test(item.reason)), true);
	assert.equal(note.in_trash, undefined);
	assert.equal(memory.in_trash, undefined);
});

test('empty Markdown tree with only trashed linked items records no conflicts', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	const repo = makeRepo(remote, { sync_path: 'missing', commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const source = { repo_id: repo._id, file_path: 'missing.md', last_synced_at: now(5000) };
	const note = makeDoc({ _id: oid('note'), host_id: repo.host_id, in_trash: true, git_source: { ...source } });
	installModelMocks({ repos: [repo], notes: [note], memories: [] });
	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(summary.conflicts, 0);
	assert.equal(summary.trashed_items, 0);
});

test('tagless note and memory updates retain fallback tags and match imported content', async (t) => {
	const remote = await createRemoteRepo();
	t.after(() => fs.rmSync(remote.root, { recursive: true, force: true }));
	for (const folder of ['notes', 'memories']) {
		fs.mkdirSync(path.join(remote.work, folder));
		fs.writeFileSync(path.join(remote.work, folder, 'a.md'), 'Original\n');
	}
	await commitAll(remote.work, 'original', now(-10000));
	await git(remote.work, ['push']);
	const repo = makeRepo(remote, { sync_mode: 'read_only', commit_sync_enabled: false });
	t.after(() => cleanupClone(repo.host_id));
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);
	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	for (const folder of ['notes', 'memories']) fs.writeFileSync(path.join(remote.work, folder, 'a.md'), 'Updated\n');
	const date = now(-5000);
	await commitAll(remote.work, 'update', date);
	await git(remote.work, ['push']);
	const summary = await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	assert.equal(summary.imported_files, 2);
	const touched = now(5000);
	for (const doc of [...state.notes, ...state.memories]) { assert.deepEqual(doc.tags, ['git-sync']); doc.updatedAt = touched; }
	await syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	for (const doc of [...state.notes, ...state.memories]) {
		assert.equal(doc.git_source.updated_at.toISOString(), gitDate(date).toISOString());
		assert.equal(doc.updatedAt, touched);
		assert.equal(doc.git_source.synced_version, touched);
	}
});

test('Git repo creation masks the saved credential without exposing the document', async (t) => {
	const key = config.gitEncryptionKey;
	config.gitEncryptionKey = crypto.randomBytes(32).toString('hex');
	t.after(() => { config.gitEncryptionKey = key; });
	let saved;
	t.mock.method(GitRepo, 'create', async ([data]) => {
		saved = new GitRepo({ ...data, project: new mongoose.Types.ObjectId(), owner: new mongoose.Types.ObjectId() });
		return [saved];
	});
	t.mock.method(AuditLog, 'create', async () => ({}));
	const repo = await createGitRepo('user', 'host', { project: 'project-1', repo_url: 'https://example.com/test.git', auth_token: 'test-credential' });
	assert.equal(repo.auth_token, '••••••••');
	assert.ok(saved.auth_token && saved.auth_token !== repo.auth_token);
	assert.equal(JSON.stringify(repo).includes(saved.auth_token), false);
	assert.equal(JSON.stringify(repo).includes('test-credential'), false);
});

async function syncFixture(t, options = {}) {
	const remote = await createRemoteRepo();
	const repo = makeRepo(remote, { commit_sync_enabled: false, ...options });
	t.after(() => { cleanupClone(repo.host_id); fs.rmSync(remote.root, { recursive: true, force: true }); });
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);
	const sync = () => syncRepo(repo._id.toString(), 'user-1', repo.host_id, { skip_lock: true, skip_audit: true });
	const local = (title, fields) => makeDoc({ _id: oid(title), host_id: repo.host_id, project: repo.project, title, ...fields });
	const publish = async (message, date) => { await commitAll(remote.work, message, date); await git(remote.work, ['push']); };
	const read = async (file) => (await git(remote.bare, ['show', 'main:' + file])).stdout;
	return { ...state, remote, repo, sync, local, publish, read };
}

test('exports plain notes and literal frontmatter, filters ignored files and protects legacy links', async (t) => {
	const { notes, memories, remote, repo, sync, local, publish, read } = await syncFixture(t, { sync_path: 'sub' });
	fs.writeFileSync(path.join(remote.work, '.gitignore'), 'sub/notes/ignored*.md\n');
	await publish('exclude note');
	const body = '---\ntitle: literal text\n---\nA < B & C';
	const note = local('.plain', { content: '', text_content: body });
	const memory = local('.memory', { content: body });
	const ignored = local('ignored new', { text_content: 'keep me' });
	notes.push(note, ignored);
	memories.push(memory);
	const first = await sync();
	assert.equal(first.exported_files, 2);
	assert.equal(first.conflicts, 1);
	assert.equal(ignored.git_source, undefined);
	assert.equal(note.git_source.file_path, 'notes/_plain.md');
	assert.equal(memory.git_source.file_path, 'memories/_memory.md');
	for (const row of [note, memory]) assert.ok((await read('sub/' + row.git_source.file_path)).endsWith(body + '\n'));
	for (const file_path of ['notes/ignored legacy.md', 'notes/.hidden.md']) {
		notes.push(local(file_path, { git_source: { repo_id: repo._id, origin: 'push', file_path, last_synced_at: now(5000) } }));
	}
	const second = await sync();
	assert.equal(second.trashed_items, 0);
	assert.equal(second.exported_files, 0);
	assert.equal(second.conflicts, 3);
	assert.equal(ignored.git_source, undefined);
	assert.equal(notes.length, 4);
	assert.equal(memories.length, 1);
});

test('push batches ignore checks across export paths and preserves literal file names', async (t) => {
	const { notes, remote, sync, local, publish, read } = await syncFixture(t, { notes_path: '-notes' });
	fs.writeFileSync(path.join(remote.work, '.gitignore'), '-notes/-skip*private.md\n-notes/-skip space.md\n');
	await publish('exclude paths with punctuation and whitespace');
	const kept = ['-keep space', '-keep\npublic', ...Array.from({ length: 127 }, (_, index) => 'entry-' + index)];
	const rejected = ['-skip\nprivate', '-skip space'];
	for (const title of [...rejected, ...kept]) notes.push(local(title, { text_content: 'Local text for ' + title }));
	const trace = path.join(remote.root, 'git-trace.log');
	const originalTrace = process.env.GIT_TRACE;
	process.env.GIT_TRACE = trace;
	t.after(() => {
		if (originalTrace === undefined) delete process.env.GIT_TRACE;
		else process.env.GIT_TRACE = originalTrace;
	});
	const result = await sync();
	assert.equal(result.exported_files, kept.length, JSON.stringify(result));
	assert.deepEqual(result.conflict_details.map(({ file_path }) => file_path), rejected.map((title) => '-notes/' + title + '.md'));
	const calls = fs.readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('built-in: git check-ignore'));
	assert.equal(calls.length, 2);
	assert.ok(calls.every((line) => line.includes('check-ignore --stdin -z')));
	for (const title of kept.slice(0, 2)) assert.ok((await read('-notes/' + title + '.md')).endsWith('Local text for ' + title + '\n'));
});

test('a Git ignore check failure prevents publishing the export batch', async (t) => {
	const { notes, memories, remote, repo, sync, local, read } = await syncFixture(t, { memories_path: 'submodule' });
	const head = (await git(remote.work, ['rev-parse', 'HEAD'])).stdout.trim();
	await git(remote.work, ['update-index', '--add', '--cacheinfo', '160000,' + head + ',submodule']);
	await git(remote.work, ['commit', '-m', 'Add a gitlink']);
	await git(remote.work, ['push']);
	const note = local('Safe note', { text_content: 'Draft' });
	const memory = local('Submodule memory', { content: 'Draft' });
	notes.push(note);
	memories.push(memory);
	await assert.rejects(sync(), /is in submodule/);
	assert.equal(repo.last_sync_status, 'failed');
	assert.equal(note.git_source, undefined);
	assert.equal(memory.git_source, undefined);
	await assert.rejects(read('notes/Safe note.md'), /does not exist/);
});

test('a full pull and push retries new and linked records edited while Git was pushing', async (t) => {
	const { notes, memories, remote, sync, local, publish, read } = await syncFixture(t);
	fs.mkdirSync(path.join(remote.work, 'memories'));
	fs.writeFileSync(path.join(remote.work, 'memories/a.md'), 'Original\n');
	await publish('original');
	await sync();
	const memory = memories[0];
	memory.content = 'snapshot A';
	memory.updatedAt = new Date(memory.git_source.last_synced_at.getTime() + 1);
	const note = local('First', { text_content: 'snapshot A' });
	notes.push(note);
	for (const [Model, item, field] of [[Note, note, 'text_content'], [Memory, memory, 'content']]) {
		// Deliver a concurrent edit immediately before the first post-push database write.
		const apply = Model.findOneAndUpdate;
		Model.findOneAndUpdate = (...args) => {
			Model.findOneAndUpdate = apply;
			item[field] = 'new local B';
			item.updatedAt = new Date(item.updatedAt.getTime() + 1);
			return apply(...args);
		};
	}
	const first = await sync();
	assert.equal(first.exported_files, 0);
	assert.equal(memory.git_source.origin, 'import');
	assert.equal(note.git_source.origin, undefined);
	for (const item of [note, memory]) {
		assert.equal(item.updatedAt.getTime() - item.git_source.synced_version.getTime(), 1);
		const raw = await read(item.git_source.file_path);
		assert.match(raw, /snapshot A/);
		assert.equal(item.git_source.last_sha, crypto.createHash('sha1').update(raw).digest('hex'));
	}
	const next = await sync();
	assert.equal(next.conflicts, 0);
	assert.equal(next.imported_files, 0);
	assert.equal(next.exported_files, 2);
	assert.equal(notes.length, 1);
	assert.equal(memories.length, 1);
	for (const item of [note, memory]) {
		assert.match(await read(item.git_source.file_path), /new local B/);
		assert.equal(item.git_source.synced_version, item.updatedAt);
	}
	const last = await sync();
	assert.equal(last.conflicts, 0);
	assert.equal(last.exported_files, 0);
	for (const item of [note, memory]) assert.equal(item.git_source.synced_version, item.updatedAt);
});

test('same-dated and backdated Git imports advance both edit versions and reject stale writes', async (t) => {
	const { notes, memories, remote, sync, publish } = await syncFixture(t);
	const date = gitDate(now(-86400000));
	for (const folder of ['notes', 'memories']) fs.mkdirSync(path.join(remote.work, folder));
	for (const [body, commitDate] of [['original', date], ['changed', date], ['older', new Date(date.getTime() - 10000)]]) {
		const versions = [...notes, ...memories].map((row) => row.updatedAt);
		for (const folder of ['notes', 'memories']) fs.writeFileSync(path.join(remote.work, folder, 'a.md'), body);
		await publish(body, commitDate);
		assert.equal((await sync()).imported_files, 2);
		assert.equal((await sync()).imported_files, 0);
		for (const [index, item] of [notes[0], memories[0]].entries()) {
			assert.equal(item.createdAt.getTime(), date.getTime());
			assert.equal(item.git_source.updated_at.getTime(), commitDate.getTime());
			assert.equal(item.git_source.synced_version.getTime(), item.updatedAt.getTime());
			if (!versions.length) continue;
			assert.ok(item.updatedAt > versions[index]);
			const Model = index ? Memory : Note;
			assert.equal(await Model.findOneAndUpdate({ _id: item._id, updatedAt: versions[index] }, { $set: { content: 'stale' } }), null);
		}
	}
});

test('a type switch in either direction cannot create a second owner or overwrite the remote', async (t) => {
	const { notes, memories, remote, sync, publish, read } = await syncFixture(t);
	for (const type of ['note', 'memory']) fs.writeFileSync(path.join(remote.work, type + '.md'), '---\ntype: ' + type + '\n---\noriginal');
	await publish('create both');
	await sync();
	for (const type of ['note', 'memory']) fs.writeFileSync(path.join(remote.work, type + '.md'), '---\ntype: ' + (type === 'memory' ? 'note' : 'memory') + '\n---\nswitched');
	await publish('switch both');
	for (let i = 0; i < 2; i++) {
		const summary = await sync();
		assert.equal(summary.conflicts, 2);
		assert.equal(summary.imported_files + summary.exported_files + summary.trashed_items, 0);
		assert.equal(notes.length, 1);
		assert.equal(memories.length, 1);
		for (const row of [notes[0], memories[0]]) {
			assert.match(row.content, /original/);
			assert.match(await read(row.git_source.file_path), /switched/);
		}
	}
});

test('an edit one millisecond after legacy sync protects a note from overwrite and a memory from trash', async (t) => {
	const { notes, memories, remote, sync, publish } = await syncFixture(t);
	fs.writeFileSync(path.join(remote.work, 'a.md'), 'Original');
	fs.writeFileSync(path.join(remote.work, 'b.md'), '---\ntype: memory\n---\nOriginal');
	await publish('original');
	await sync();
	for (const item of [notes[0], memories[0]]) {
		delete item.git_source.synced_version;
		item.updatedAt = new Date(item.git_source.last_synced_at.getTime() + 1);
		item.content = 'local change';
	}
	fs.writeFileSync(path.join(remote.work, 'a.md'), 'Remote change');
	fs.unlinkSync(path.join(remote.work, 'b.md'));
	await publish('change and delete');
	const summary = await sync();
	assert.equal(summary.conflicts, 2);
	assert.equal(summary.trashed_items + summary.imported_files + summary.exported_files, 0);
	assert.equal(notes[0].content, 'local change');
	assert.equal(memories[0].content, 'local change');
});

test('repeated directory separators keep one canonical Git owner across syncs', async (t) => {
	const { notes, memories, sync, local } = await syncFixture(t, { notes_path: 'nested//notes//', memories_path: 'nested//memories/' });
	notes.push(local('Alpha', { text_content: 'First' }));
	memories.push(local('Beta', { content: 'Second' }));
	assert.equal((await sync()).exported_files, 2);
	assert.equal(notes[0].git_source.file_path, 'nested/notes/Alpha.md');
	assert.equal(memories[0].git_source.file_path, 'nested/memories/Beta.md');
	const second = await sync();
	assert.equal(second.conflicts, 0);
	assert.equal(second.exported_files, 0);
	assert.equal(notes.length, 1);
	assert.equal(memories.length, 1);
});

test('selects the fetched branch even when a stale local copy exists and rejects a tag-only branch', async (t) => {
	const { notes, repo, remote, sync } = await syncFixture(t, { sync_mode: 'read_only' });
	await sync();
	const checkout = path.join('assets', 'git-repos', repo.host_id, repo._id.toString());
	const original = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim();
	await git(checkout, ['branch', 'topic']);
	await git(remote.work, ['switch', '-c', 'topic']);
	fs.writeFileSync(path.join(remote.work, 'topic.md'), 'Fetched topic');
	await commitAll(remote.work, 'remote topic');
	await git(remote.work, ['tag', 'only-a-tag']);
	await git(remote.work, ['push', 'origin', 'topic', 'refs/tags/only-a-tag']);
	repo.branch = 'topic';
	assert.equal((await sync()).imported_files, 1);
	assert.match(notes[0].content, /Fetched topic/);
	assert.equal((await git(checkout, ['branch', '--show-current'])).stdout.trim(), 'topic');
	assert.equal((await git(checkout, ['rev-parse', 'refs/heads/main'])).stdout.trim(), original);
	assert.equal((await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(), (await git(remote.work, ['rev-parse', 'HEAD'])).stdout.trim());
	repo.branch = 'only-a-tag';
	await assert.rejects(sync(), /couldn't find remote ref refs\/heads\/only-a-tag/);
	assert.equal(repo.last_sync_status, 'failed');
	assert.equal(notes.length, 1);
});

test('imports only tracked Markdown and commits only intended exports after a dirty checkout', async (t) => {
	const { notes, remote, repo, local, publish, sync } = await syncFixture(t, { sync_path: 'sub' });
	fs.mkdirSync(path.join(remote.work, 'sub'));
	fs.writeFileSync(path.join(remote.work, 'sub', 'remote.md'), 'remote version');
	await publish('tracked Markdown');
	assert.equal((await sync()).imported_files, 1);
	const checkout = path.join('assets', 'git-repos', repo.host_id, repo._id.toString());
	const files = { 'remote.md': 'interrupted tracked change', 'staged.md': 'interrupted staged file', 'loose.md': 'interrupted loose file', 'loose.txt': 'unrelated loose file' };
	for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(checkout, 'sub', file), value);
	await git(checkout, ['add', '--', 'sub/staged.md']);
	notes.push(local('Bracket [a]', { text_content: 'intended export' }));
	const summary = await sync();
	assert.equal(summary.imported_files, 0);
	assert.equal(summary.exported_files, 1);
	assert.equal(notes.length, 2);
	assert.match(notes[0].content, /remote version/);
	assert.equal((await git(remote.bare, ['show', 'main:sub/remote.md'])).stdout, 'remote version');
	const paths = (await git(remote.bare, ['ls-tree', '-r', '--name-only', 'main', '--', 'sub/'])).stdout.trim().split('\n');
	assert.deepEqual(paths, ['sub/notes/Bracket [a].md', 'sub/remote.md']);
	assert.equal(fs.readFileSync(path.join(checkout, 'sub', 'loose.md'), 'utf8'), files['loose.md']);
});

test('reports Git edits and deletions as conflicts for Obsidian-linked or pending records', async (t) => {
	const { notes, memories, remote, sync, publish } = await syncFixture(t);
	const files = { 'edit.md': 'Original note', 'delete.md': '---\ntype: memory\n---\nOriginal memory', 'pending.md': 'Original pending' };
	for (const [file, contents] of Object.entries(files)) fs.writeFileSync(path.join(remote.work, file), contents);
	await publish('create protected files');
	await sync();
	const edited = notes.find((doc) => doc.git_source.file_path === 'edit.md');
	const pending = notes.find((doc) => doc.git_source.file_path === 'pending.md');
	const deleted = memories[0];
	edited.obsidian_source = { file_id: oid('vault-note') };
	pending.obsidian_source = { export_pending: 'export-token' };
	deleted.obsidian_source = { file_id: oid('vault-memory'), export_pending: 'export-token' };
	fs.writeFileSync(path.join(remote.work, 'edit.md'), 'Git edit');
	fs.writeFileSync(path.join(remote.work, 'pending.md'), 'Git pending edit');
	fs.unlinkSync(path.join(remote.work, 'delete.md'));
	await publish('edit and delete protected files');
	const summary = await sync();
	assert.equal(summary.imported_files + summary.exported_files + summary.trashed_items, 0);
	assert.deepEqual(summary.conflict_details.map(({ file_path }) => file_path).sort(), Object.keys(files).sort());
	assert.ok(summary.conflict_details.every(({ reason }) => /Obsidian/.test(reason)));
	assert.match(edited.content, /Original note/);
	assert.match(pending.content, /Original pending/);
	assert.equal(deleted.in_trash, undefined);
	assert.equal(deleted.obsidian_source.export_pending, 'export-token');
});

test('a vault link created without a version change fences a Git import or delete', async (t) => {
	const { notes, memories, remote, sync, publish } = await syncFixture(t);
	fs.writeFileSync(path.join(remote.work, 'edit.md'), 'Original note');
	fs.writeFileSync(path.join(remote.work, 'delete.md'), '---\ntype: memory\n---\nOriginal memory');
	await publish('create records');
	await sync();
	fs.writeFileSync(path.join(remote.work, 'edit.md'), 'Git edit');
	fs.unlinkSync(path.join(remote.work, 'delete.md'));
	await publish('edit and delete records');
	for (const [Model, item] of [[Note, notes[0]], [Memory, memories[0]]]) {
		const apply = Model.findOneAndUpdate;
		Model.findOneAndUpdate = (...args) => {
			item.obsidian_source = { file_id: oid('vault-file') };
			return apply(...args);
		};
	}
	const summary = await sync();
	assert.equal(summary.conflicts, 2);
	assert.equal(summary.imported_files + summary.trashed_items, 0);
	assert.match(notes[0].content, /Original note/);
	assert.equal(memories[0].in_trash, undefined);
});

test('Git schedule validation applies to create and update before writes', async (t) => {
	for (const [field, min] of [['sync_interval', 5], ['commit_history_days', 1]]) {
		for (const value of [min - 1, 0, min + 0.01, String(min), null, true, Infinity]) {
			const expected = { status: 400, message: new RegExp(field) };
			await assert.rejects(createGitRepo('user', 'host', { [field]: value }), expected);
			await assert.rejects(updateGitRepo('host', 'repo', { [field]: value }), expected);
		}
	}
	mockSyncLease(t);
	const values = { sync_interval: 5, commit_history_days: 1 };
	const update = t.mock.method(GitRepo, 'findOneAndUpdate', async () => values);
	await updateGitRepo('host', 'repo', values);
	assert.deepEqual(update.mock.calls[0].arguments[1].$set, values);
	assert.equal(update.mock.calls[0].arguments[2].runValidators, true);
});

test('settings and deletion use the sync lock and workers load settings only under that lock', async (t) => {
	const coordinator = mockSyncLease(t);
	let busy = true;
	coordinator.acquireLock.mock.mockImplementation(async (key) => {
		assert.equal(key, 'git-sync:abc');
		return busy ? null : { key, token: 'worker', expiresAt: now(600000) };
	});
	const load = t.mock.method(GitRepo, 'findOne', async () => ({ enabled: false }));
	const remove = t.mock.method(GitRepo, 'findOneAndDelete', async () => null);
	const update = t.mock.method(GitRepo, 'findOneAndUpdate', async () => null);
	const rejected = { code: 'git_sync_busy', status: 409 };
	await assert.rejects(updateGitRepo('host', 'ABC', { sync_mode: 'read_only' }), rejected);
	await assert.rejects(deleteGitRepo('host', 'abc'), rejected);
	await assert.rejects(syncRepo('abc', 'user', 'host'), rejected);
	assert.equal(load.mock.callCount() + remove.mock.callCount() + update.mock.callCount(), 0);
	busy = false;
	await assert.rejects(syncRepo('abc', 'user', 'host'), /disabled/);
	assert.equal(load.mock.callCount(), 1);
	assert.equal(await deleteGitRepo('host', 'abc'), null);
	assert.equal(remove.mock.calls[0].arguments[1].session, 'unit-session');
	assert.equal(coordinator.releaseLock.mock.callCount(), 2);
});

test('source changes require an unlinked repo and include trashed records and commit memories', async (t) => {
	mockSyncLease(t);
	const repo = makeRepo({ bare: 'https://example.com/source' }, { sync_path: 'files' });
	const state = { repos: [repo], notes: [], memories: [] };
	installModelMocks(state);
	const update = (data) => updateGitRepo(repo.host_id, repo._id.toString(), data);
	for (const [rows, field] of [[state.notes, 'git_source'], [state.memories, 'git_source'], [state.memories, 'git_commit']]) {
		rows.push({ host_id: repo.host_id, [field]: { repo_id: repo._id }, in_trash: true });
		for (const value of [{ sync_path: 'other' }, { repo_url: 'https://example.com/new' }, { branch: 'other' }]) {
			await assert.rejects(update(value), { status: 409, code: 'git_source_linked' });
		}
		assert.equal((await update({ sync_path: 'files/', branch: 'main', sync_mode: 'read_only' })).sync_mode, 'read_only');
		rows.pop();
	}
	assert.equal((await update({ branch: 'other' })).branch, 'other');
});

test('new table exports and commented YAML edits conflict without discarding source content', async (t) => {
	const { remote, notes, sync, local, publish, read } = await syncFixture(t);
	const raw = '---\ntitle: Original # inline\n  # indented\n---\nBody\n';
	fs.writeFileSync(path.join(remote.work, 'original.md'), raw);
	await publish('original');
	await sync();
	notes[0].title = 'Edited';
	notes[0].updatedAt = now(5000);
	notes.push(local('Table', { content: '<table><tr><td>A</td></tr></table>' }));
	const summary = await sync();
	assert.equal(summary.exported_files, 0);
	assert.equal(summary.conflicts, 2);
	assert.equal(await read('original.md'), raw);
	assert.equal(notes[1].git_source, undefined);
});

test('large history windows and future commit dates cannot break the sync clock', async (t) => {
	const { remote, notes, memories, sync, publish } = await syncFixture(t, { commit_sync_enabled: true, commit_history_days: 1_000_000_000 });
	fs.writeFileSync(path.join(remote.work, 'future.md'), 'Body\n');
	const future = new Date(Math.floor(Date.now() / 1000) * 1000 + 86400000);
	await publish('future', future);
	await sync();
	const memory = memories.find((item) => item.git_commit?.committed_at?.getTime() === future.getTime());
	assert.ok(memory);
	assert.equal(notes[0].git_source.updated_at.getTime(), future.getTime());
	for (const item of [notes[0], memory]) {
		assert.equal(item.updatedAt.getTime(), item.git_imported_at.getTime());
		assert.ok(item.createdAt <= item.updatedAt);
	}
});

test('metadata changes preserve exact table Markdown, custom YAML, comments and memory bodies', async (t) => {
	const { remote, notes, memories, sync, publish, read } = await syncFixture(t);
	const body = '\n| Left | Right |\n| :--- | ---: |\n| **x** | [link](url) |  \n\n';
	const custom = '# keep this\npublished: 2026-04-01\nextra:\n  flag: true\n  names: [one, two]\n';
	for (const type of ['note', 'memory']) {
		fs.writeFileSync(path.join(remote.work, type + '.md'), '---\ntitle: "Issue #42"\n' + custom + 'type: ' + type + '\ntags:\n  - alpha\n---\n' + body);
	}
	await publish('original');
	await sync();
	for (const item of [notes[0], memories[0]]) {
		item.title = 'New: title';
		item.tags = ['tag-1', 'tag-2'];
		item.updatedAt = now(5000);
	}
	assert.equal((await sync()).exported_files, 2);
	for (const type of ['note', 'memory']) {
		const raw = await read(type + '.md');
		assert.ok(raw.endsWith('---\n' + body));
		assert.ok(raw.includes(custom));
		assert.match(raw, /title: "New: title"/);
		assert.match(raw, /tags: \["tag-1","tag-2"\]/);
	}
	const before = await read('note.md');
	notes[0].content = notes[0].content.replace('Left', 'Edited');
	notes[0].updatedAt = now(10000);
	const summary = await sync();
	assert.equal(summary.conflicts, 1);
	assert.equal(summary.exported_files, 0);
	assert.equal(await read('note.md'), before);
	notes[0].content = '';
	notes[0].text_content = 'Flattened';
	assert.equal((await sync()).conflicts, 1);
	assert.equal(await read('note.md'), before);
});

test('adds missing YAML to a linked file without altering its body, then exports a safe body edit', async (t) => {
	const { remote, notes, sync, publish, read } = await syncFixture(t);
	fs.writeFileSync(path.join(remote.work, 'original.md'), '**hello**');
	await publish('original');
	await sync();
	const note = notes[0];
	note.title = 'Edited';
	note.updatedAt = now(5000);
	assert.equal((await sync()).exported_files, 1);
	assert.equal(await read('original.md'), '---\ntitle: "Edited"\n---\n**hello**');
	note.content = '<p>Updated body</p>';
	note.updatedAt = now(10000);
	assert.equal((await sync()).exported_files, 1);
	assert.equal(await read('original.md'), '---\ntitle: "Edited"\n---\nUpdated body\n');
});

function interruptAfterPush() {
	const apply = Note.findOneAndUpdate;
	Note.findOneAndUpdate = (...args) => {
		if (!args[0]['git_source.pending_commit']) return apply(...args);
		Note.findOneAndUpdate = apply;
		throw new Error('simulated crash after push');
	};
}

test('interrupted exports recover new and linked paths and preserve newer local edits', async (t) => {
	const { remote, notes, memories, sync, local, publish, read } = await syncFixture(t);
	fs.writeFileSync(path.join(remote.work, 'linked.md'), '---\ntype: memory\n---\nOriginal\n');
	await publish('original');
	await sync();
	const memory = memories[0];
	memory.content = 'edited memory';
	memory.updatedAt = now(5000);
	const note = local('New', { text_content: 'first version' });
	notes.push(note);
	interruptAfterPush();
	await assert.rejects(sync(), /simulated crash/);
	const commit = (await git(remote.bare, ['rev-parse', 'main'])).stdout.trim();
	for (const item of [note, memory]) {
		const source = item.git_source;
		assert.equal(source.pending_version, item.updatedAt);
		assert.equal(source.pending_commit, commit);
		assert.equal(source.pending_sha, crypto.createHash('sha1').update(await read(source.file_path)).digest('hex'));
	}
	note.text_content = 'newer local edit';
	note.updatedAt = now(10000);
	const retry = await sync();
	assert.equal(retry.imported_files + retry.conflicts, 0);
	assert.equal(notes.length, 1);
	assert.equal(memories.length, 1);
	assert.match(await read('notes/New.md'), /newer local edit/);
	assert.match(await read('linked.md'), /edited memory/);
	assert.equal((await sync()).exported_files, 0);
	for (const item of [note, memory]) {
		assert.equal(item.git_source.synced_version, item.updatedAt);
		assert.equal(item.git_source.pending_sha, undefined);
	}
});

test('remote edits or deletion after an interrupted push produce conflicts without recreating files', async (t) => {
	const { remote, notes, sync, local, publish, read } = await syncFixture(t);
	notes.push(local('Edit', { text_content: 'old' }), local('Delete', { text_content: 'old' }));
	interruptAfterPush();
	await assert.rejects(sync(), /simulated crash/);
	await git(remote.work, ['pull', '--ff-only']);
	fs.writeFileSync(path.join(remote.work, 'notes/Edit.md'), 'different remote edit\n');
	fs.unlinkSync(path.join(remote.work, 'notes/Delete.md'));
	await publish('change and delete remotely');
	const retry = await sync();
	assert.equal(retry.conflicts, 2);
	assert.equal(retry.imported_files + retry.exported_files + retry.trashed_items, 0);
	assert.equal(notes.length, 2);
	assert.equal(await read('notes/Edit.md'), 'different remote edit\n');
	await assert.rejects(read('notes/Delete.md'));
});

test('an interrupted reservation retries an unpushed path even if a new item wants that name', async (t) => {
	const { notes, sync, local, read } = await syncFixture(t);
	const first = local('Draft', { text_content: 'reserved' });
	const second = local('Other', { text_content: 'second' });
	notes.push(first, second);
	const write = Note.updateOne;
	Note.updateOne = (...args) => {
		if (args[0]._id !== second._id) return write(...args);
		Note.updateOne = write;
		return { matchedCount: 0 };
	};
	await assert.rejects(sync(), /changed before Git export/);
	assert.ok(first.git_source.pending_sha);
	assert.equal(first.git_source.last_sha, undefined);
	await assert.rejects(read('notes/Draft.md'));
	second.title = 'Draft';
	notes.reverse();
	const retry = await sync();
	assert.equal(retry.conflicts, 0);
	assert.equal(retry.exported_files, 2);
	assert.match(await read('notes/Draft.md'), /reserved/);
	assert.match(await read('notes/Draft-2.md'), /second/);
});

test('Git keeps leading code indentation on import and metadata-only edits and refreshes changed records', async (t) => {
	const { remote, repo, notes, memories, sync, publish, read } = await syncFixture(t);
	const { setupSocketIO } = await import('../modules/socket.js');
	const { createServer } = await import('node:http');
	const { adapter } = config.socketIO;
	const delay = config.socketEmitDelay;
	config.socketIO.adapter = 'memory';
	config.socketEmitDelay = 0;
	const io = await setupSocketIO(createServer());
	t.after(async () => {
		config.socketIO.adapter = adapter;
		config.socketEmitDelay = delay;
		await io.close();
	});
	const events = [];
	t.mock.method(io, 'to', (room) => ({ emit: (event) => events.push([room, event]) }));
	const code = '    code example\n    second line\n';
	for (const type of ['note', 'memory']) fs.writeFileSync(path.join(remote.work, type + '.md'), '---\ntype: ' + type + '\n---\n' + code);
	await publish('indented markdown');
	assert.equal((await sync()).imported_files, 2);
	assert.match(notes[0].content, /^<pre><code>code example\nsecond line/);
	assert.equal(memories[0].content, code.slice(0, -1));
	assert.deepEqual(events, ['counts:refresh', 'records:refresh'].map((event) => ['tenant:' + repo.host_id, event]));
	events.length = 0;
	await sync();
	assert.deepEqual(events, [['tenant:' + repo.host_id, 'counts:refresh']]);
	for (const item of [notes[0], memories[0]]) {
		item.tags = ['edited'];
		item.updatedAt = now(5000);
	}
	assert.equal((await sync()).exported_files, 2);
	for (const type of ['note', 'memory']) assert.ok((await read(type + '.md')).endsWith('---\n' + code));
	events.length = 0;
	await git(remote.work, ['pull', '--ff-only']);
	const malformed = '---\ntags: [broken\n---\n';
	const unclosed = '---\ntitle: Missing closing delimiter\n';
	fs.writeFileSync(path.join(remote.work, 'bad-title.md'), '---\ntitle: {en: Hi}\n---\n');
	fs.writeFileSync(path.join(remote.work, 'bad-tags.md'), '---\ntags: [{name: work}]\n---\n');
	fs.writeFileSync(path.join(remote.work, 'note.md'), malformed);
	fs.writeFileSync(path.join(remote.work, 'unclosed.md'), unclosed);
	fs.writeFileSync(path.join(remote.work, 'z-good.md'), 'Imported after the malformed files');
	await publish('add malformed frontmatter and another note');
	const linked = notes[0];
	const previousSource = { ...linked.git_source };
	linked.tags = ['pending edit'];
	linked.updatedAt = now(10_000);
	const result = await sync();
	assert.equal(repo.last_sync_status, 'success');
	assert.equal(result.imported_files, 1);
	assert.equal(result.exported_files, 0);
	assert.equal(result.trashed_items, 0);
	assert.deepEqual(result.conflict_details.map(({ file_path }) => file_path), ['bad-tags.md', 'bad-title.md', 'note.md', 'unclosed.md']);
	assert.equal(notes.some((note) => note.git_source.file_path === 'z-good.md'), true);
	assert.equal(notes.some((note) => note.git_source.file_path === 'unclosed.md'), false);
	assert.deepEqual(linked.git_source, previousSource);
	assert.deepEqual(linked.tags, ['pending edit']);
	assert.equal(await read('note.md'), malformed);
	assert.equal(await read('unclosed.md'), unclosed);
	assert.deepEqual(events, ['counts:refresh', 'records:refresh'].map((event) => ['tenant:' + repo.host_id, event]));
});

test('Git exports adjacent paragraphs but rejects formatting that Markdown cannot reproduce', async (t) => {
	const { notes, sync, local, read } = await syncFixture(t);
	const note = local('Paragraphs', { content: '<p>First</p><p>Second</p>' });
	notes.push(note, local('Unsupported', { content: '<p>First</p><p><u>Second</u></p>' }));
	const first = await sync();
	assert.equal(first.exported_files, 1);
	assert.equal(first.conflicts, 1);
	assert.ok((await read(note.git_source.file_path)).endsWith('First\n\nSecond\n'));
	note.content = '<p>First</p><p>Edited</p>';
	note.updatedAt = now(5000);
	assert.equal((await sync()).exported_files, 1);
	assert.ok((await read(note.git_source.file_path)).endsWith('First\n\nEdited\n'));
});

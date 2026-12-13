import { beforeEach as beforeProject, afterEach as afterProject } from 'node:test';
import { mockActiveProject } from './helpers/active-project.js';
let restoreProject;
beforeProject(() => { restoreProject = mockActiveProject(); });
afterProject(() => { restoreProject(); });
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { Project } from '../model/project.js';
import { GraphLink } from '../model/graph_link.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { ObsidianBlob } from '../model/obsidian_blob.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { ObsidianChange } from '../model/obsidian_change.js';
import { ObsidianRevision } from '../model/obsidian_revision.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import mongoose from '../model/mongoose.js';
import { __test as syncTest, syncStreamientItem } from '../services/obsidian_sync_service.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../config.js';
import { accountWork } from '../modules/tenancy.js';
import { storeBuffer, readBlobBuffer } from '../services/obsidian_blob_service.js';

afterEach(() => mock.restoreAll());

describe('Obsidian record projection ownership', () => {
	it('never imports a Streamient export back into the authoritative record', async () => {
		const connection = { _id: 'connection', host_id: 'tenant', owner: 'owner', project: 'source', sequence: 0, storage_bytes: 10 };
		const file = { _id: 'file', host_id: 'tenant', connection: 'connection', project: 'source', memory: 'record', path: 'Source/Memory.md', kind: 'markdown', revision: 1, size: 10, sha256: 'old', blob: 'blob', modified_at: new Date('2026-01-01'), async save() { return this; } };
		mock.method(ObsidianRevision, 'create', async (value) => value);
		mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: ++connection.sequence }));
		mock.method(ObsidianConnection, 'updateOne', async () => ({}));
		mock.method(ObsidianChange, 'create', async (value) => value);
		mock.method(ObsidianBlob, 'findOne', () => { throw new Error('An export must not read the blob for reimport'); });
		mock.method(mongoose.connection, 'transaction', async (callback) => callback(undefined));
		mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update) => ({ ...file, ...update.$set }));
		const mutation = mock.method(Memory, 'findOneAndUpdate', () => { throw new Error('An export must not rewrite or trash its record'); });
		for (const operation of ['create', 'update', 'trash', 'restore']) await syncTest.commitFile(connection, file, operation, { modifiedAt: new Date(), source: 'streamient', updateRecord: false, operationId: operation });
		assert.equal(mutation.mock.callCount(), 0);
		assert.equal(file.is_indexed, true);
		assert.equal(file.in_trash, false);
		assert.equal(file.revision, 5);
	});
	it('rejects late content or type changes when the linked record moved or was relinked', async () => {
		for (const [type, Model] of [['note', Note], ['memory', Memory], ['url', Url]]) {
			const record = { _id: 'record', project: 'destination', updatedAt: new Date() };
			const write = mock.method(Model, 'findOneAndUpdate', async (filter) => {
				assert.equal(filter.project, 'source');
				assert.equal(filter.host_id, 'tenant');
				assert.equal(filter['obsidian_source.file_id'], 'old-file');
				return null;
			});
			const file = { _id: 'old-file', host_id: 'tenant', project: 'source', connection: 'old-connection', path: 'Old.md', [type]: 'record', modified_at: new Date() };
			const raw = `---\nstreamient_type: ${type}\nurl: https://example.com\n---\nOld content`;
			await assert.rejects(syncTest.projectMarkdownFile(file, raw, 'owner'), { code: 'projection_changed', status: 409 });
			assert.equal(write.mock.callCount(), 1);
			file.projection_detached = true;
			assert.equal(await syncTest.projectMarkdownFile(file, raw, 'owner'), null);
			assert.equal(write.mock.callCount(), 1);
		}
		mock.method(Note, 'findOneAndDelete', async (filter) => { assert.equal(filter.project, 'source'); assert.equal(filter['obsidian_source.file_id'], 'old-file'); return null; });
		await assert.rejects(syncTest.projectMarkdownFile({ _id: 'old-file', host_id: 'tenant', project: 'source', path: 'Old.md', note: 'record' }, '---\nstreamient_type: memory\n---\nOld content', 'owner'), { code: 'projection_changed' });
	});
	it('publishes the updated record after genuine Markdown edits while retaining URL crawl fields', async () => {
		const original = { _id: 'record', project: 'project', updatedAt: new Date(), title: 'Old', url: 'https://example.com/new', text_content: 'Crawler text', crawl_enabled: true };
		mock.method(Url, 'findOneAndUpdate', async (filter, update, options) => {
			if (update.$inc) return original;
			assert.equal(options.returnDocument, 'after');
			assert.equal(options.timestamps, false);
			assert.equal(update.$set.text_content, undefined);
			assert.equal(update.$set.crawl_enabled, undefined);
			return { ...original, ...update.$set };
		});
		const record = await syncTest.projectMarkdownFile({ _id: 'file', url: 'record', host_id: 'tenant', project: 'project', connection: 'connection', path: 'URL.md', modified_at: new Date() }, '---\nstreamient_type: url\ntitle: New\nurl: https://example.com/new\n---\nNew description', 'owner');
		assert.equal(record.title, 'New');
		assert.equal(record.description, 'New description');
		assert.equal(record.text_content, 'Crawler text');
		assert.equal(record.crawl_enabled, true);
	});
});

it('rejects conflicting linked Markdown fields before writing a note or memory', async () => {
	const { updateNote } = await import('../services/note_service.js');
	const { updateMemory } = await import('../services/memory_service.js');
	for (const [Model, update] of [[Note, updateNote], [Memory, updateMemory]]) {
		mock.method(Model, 'findOne', () => ({ select() { return this; }, lean: async () => ({ project: 'project', obsidian_source: { file_id: 'file' } }) }));
		for (const fields of [{ tags: [] }, { title: '' }, { content: 'other' }, { project: 'project' }, { text_content: '' }]) {
			await assert.rejects(update('tenant', 'record', { markdown_content: '# Title', ...fields }), { status: 400, code: 'mixed_markdown_update' });
		}
	}
});

it('refuses to relabel previously crawled content through linked Markdown', async () => {
	mock.method(Url, 'findOneAndUpdate', async () => ({ url: 'https://example.com/original' }));
	const file = { _id: 'file', url: 'record', host_id: 'tenant', project: 'project', connection: 'connection', path: 'URL.md' };
	await assert.rejects(syncTest.projectMarkdownFile(file, '---\nstreamient_type: url\nurl: https://example.com/new\n---\nNew page', 'owner'), { status: 409, code: 'url_address_change' });
});

it('finds pending linked exports including trash and rejects superseded acknowledgments in the file transaction', async () => {
	const connection = { _id: 'connection', host_id: 'tenant', project: 'project' };
	const pending = syncTest.pendingProjectQuery(connection);
	assert.equal(pending.host_id, 'tenant');
	assert.deepEqual(pending.$or[1], { 'obsidian_source.connection_id': 'connection', 'obsidian_source.export_pending': { $exists: true } });
	const session = {};
	const file = { _id: 'file', path: 'Note.md', note: 'record', revision: 0, size: 0 };
	mock.method(Note, 'updateOne', async (filter, update, options) => {
		assert.equal(options.session, session);
		assert.equal(options.timestamps, false);
		assert.deepEqual(filter, { _id: 'record', host_id: 'tenant', project: 'project', 'obsidian_source.file_id': 'file', 'obsidian_source.export_pending': 'older' });
		assert.deepEqual(update, { $unset: { 'obsidian_source.export_pending': '' } });
		return { matchedCount: 0 };
	});
	await assert.rejects(syncTest.commitFile(connection, file, 'trash', { itemType: 'note', itemId: 'record', exportToken: 'older', updateRecord: false }, { session }), { code: 'stale_record' });
});

it('advances a linked projection version despite repeated or older device timestamps', async () => {
	const file = { _id: 'file', host_id: 'tenant', project: 'project', note: 'note', path: 'Draft.md', modified_at: new Date(1) };
	const initial = new Date(Date.now() + 60_000);
	let record = { _id: 'note', updatedAt: initial };
	mock.method(Note, 'findOneAndUpdate', async (filter, update, options) => {
		if (update.$inc) return record;
		assert.equal(options.timestamps, false);
		assert.equal(filter.updatedAt, record.updatedAt);
		record = { ...record, ...update.$set };
		return record;
	});
	await syncTest.emitBuffer.run([], async () => {
		const first = await syncTest.projectMarkdownFile(file, 'First', 'owner');
		const second = await syncTest.projectMarkdownFile(file, 'Second', 'owner');
		assert.ok(first.updatedAt > initial);
		assert.ok(second.updatedAt > first.updatedAt);
		assert.equal(file.modified_at.getTime(), 1);
		await assert.rejects(syncTest.projectMarkdownFile(file, 'Stale', 'owner', undefined, first.updatedAt.toISOString()), { code: 'stale_record' });
	});
});

it('queues cleanup of a replaced Markdown record in the projection transaction without purging its file', async () => {
	const receipts = [];
	const session = {};
	mock.method(TrashCleanup, 'create', async ([row], opts) => { assert.equal(opts.session, session); receipts.push(row); });
	for (const [from, to, Original, Replacement] of [['note', 'memory', Note, Memory], ['memory', 'note', Memory, Note]]) {
		const file = { _id: 'file', host_id: 'tenant', project: 'project', [from]: 'old', path: 'Draft.md', modified_at: new Date(1) };
		mock.method(Original, 'findOneAndDelete', async (filter, opts) => {
			assert.equal(filter['obsidian_source.file_id'], 'file');
			assert.equal(opts.session, session);
			return { _id: 'old' };
		});
		mock.method(Replacement, 'create', async ([data], opts) => {
			assert.equal(opts.session, session);
			assert.equal(data.obsidian_source.file_id, 'file');
			assert.ok(data.updatedAt > file.modified_at);
			return [{ _id: 'new', ...data }];
		});
		await syncTest.emitBuffer.run([], () => syncTest.projectMarkdownFile(file, `---\nstreamient_type: ${to}\n---\nKept`, 'owner', session));
		assert.equal(file[from], null);
		assert.equal(file[to], 'new');
	}
	assert.deepEqual(receipts, [{ host_id: 'tenant', type: 'notes', source_id: 'old' }, { host_id: 'tenant', type: 'memories', source_id: 'old' }]);
});

it('rejects extension changes that would leave a linked Markdown record attached to a binary file', async () => {
	const revision = mock.method(ObsidianRevision, 'create', async () => {});
	for (const field of ['note', 'memory', 'url']) {
		const file = { _id: 'file', [field]: 'record', path: 'Draft.md', revision: 1, blob: 'old' };
		for (const operation of ['rename', 'update', 'restore']) {
			await assert.rejects(syncTest.commitFile({}, file, operation, { path: 'Draft.txt' }), { status: 409, code: 'markdown_type_change' });
			assert.equal(file.path, 'Draft.md');
		}
	}
	assert.equal(revision.mock.callCount(), 0);
});

it('sets the vault owner only when creating a Markdown projection', async () => {
	for (const [type, Model] of [['note', Note], ['memory', Memory], ['url', Url]]) {
		const file = { _id: 'file', host_id: 'tenant', project: 'project', path: 'Draft.md' };
		const raw = `---\nstreamient_type: ${type}\nurl: https://example.com\n---\nBody`;
		mock.method(Model, 'create', async (data) => ({ _id: 'item', ...data }));
		const record = await syncTest.emitBuffer.run([], () => syncTest.projectMarkdownFile(file, raw, 'creator'));
		assert.equal(record.owner, 'creator');
		mock.method(Model, 'findOneAndUpdate', async (_, update) => {
			if (update.$set) assert.equal(Object.hasOwn(update.$set, 'owner'), false);
			return { ...record, ...update.$set };
		});
		const updated = await syncTest.emitBuffer.run([], () => syncTest.projectMarkdownFile(file, raw, 'other'));
		assert.equal(updated.owner, 'creator');
	}
});

it('rechecks each incomplete export and its exact binding before unlinking or deleting history', async () => {
	const connection = { _id: 'conn', host_id: 'tenant', project: 'project' };
	const session = {};
	const rows = ['completed', 'rebound', 'replaced', 'placeholder', 'missing'].map((_id) => ({ _id, obsidian_source: { connection_id: 'conn', file_id: _id + '-file' } }));
	mock.method(Note, 'aggregate', async () => rows);
	for (const Model of [Memory, Url]) mock.method(Model, 'aggregate', async () => []);
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(session));
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, _, opts) => {
		assert.equal(opts.session, session);
		assert.equal(filter.connection, 'conn');
		assert.equal(filter.host_id, 'tenant');
		if (filter._id === 'missing-file') return null;
		const note = filter._id === 'replaced-file' ? 'another-note' : filter._id.split('-')[0];
		return { ...filter, note, revision: 0, project: 'project', blob: note === 'completed' ? 'published' : null };
	});
	const unlink = mock.method(Note, 'updateOne', async (filter, update, opts) => {
		assert.equal(opts.session, session);
		assert.equal(filter['obsidian_source.file_id'], filter._id + '-file');
		assert.equal(filter['obsidian_source.connection_id'], 'conn');
		assert.equal(filter.project, 'project');
		assert.equal(filter.host_id, 'tenant');
		assert.deepEqual(filter.in_trash, { $ne: true });
		assert.deepEqual(update, { $unset: { obsidian_source: '' } });
		return { matchedCount: filter._id === 'rebound' ? 0 : 1 };
	});
	const remove = mock.method(ObsidianFile, 'deleteOne', async (filter, opts) => {
		assert.equal(opts.session, session);
		assert.deepEqual(filter, { host_id: 'tenant', connection: 'conn', _id: 'placeholder-file', blob: null, revision: 0, note: 'placeholder' });
		return { deletedCount: 1 };
	});
	const changes = mock.method(ObsidianChange, 'deleteMany', async (filter, opts) => {
		assert.equal(opts.session, session);
		assert.deepEqual(filter, { host_id: 'tenant', connection: 'conn', file: 'placeholder-file' });
	});
	const candidates = await syncTest.staleProjectItemBatch(connection, 25);
	assert.deepEqual(candidates.map(({ item }) => item._id), ['placeholder', 'missing']);
	assert.deepEqual(unlink.mock.calls.map(({ arguments: [query] }) => query._id), ['rebound', 'placeholder', 'missing']);
	assert.equal(remove.mock.callCount(), 1);
	assert.equal(changes.mock.callCount(), 1);
});

it('removes graph links in the same transaction as a vault trash and aborts on cleanup failure', async () => {
	const session = {};
	const connection = { _id: 'conn', host_id: 'tenant', project: 'project' };
	const record = { _id: 'note', updatedAt: new Date() };
	const file = { _id: 'file', host_id: 'tenant', note: 'note', project: 'project', path: 'Draft.md', revision: 1 };
	mock.method(Note, 'findOneAndUpdate', async (_, update, opts) => {
		assert.equal(opts.session, session);
		if (update.$set) assert.equal(update.$set.in_trash, true);
		return record;
	});
	mock.method(GraphLink, 'deleteMany', async (filter, opts) => {
		assert.equal(opts.session, session);
		assert.deepEqual(filter, { host_id: 'tenant', $or: [{ source_id: { $in: ['note'] } }, { target_id: { $in: ['note'] } }] });
		throw new Error('Cleanup interrupted');
	});
	const publish = mock.method(ObsidianFile, 'findOneAndUpdate', async () => null);
	await assert.rejects(syncTest.commitFileAtomic(connection, file, 'trash', { source: 'obsidian', modifiedAt: new Date() }, (callback) => callback(session)), /Cleanup interrupted/);
	assert.equal(publish.mock.callCount(), 0);
});

it('leaves a stale export untouched if the project is deactivated before repair', async () => {
	mock.method(Note, 'aggregate', async () => [{ _id: 'note', obsidian_source: { file_id: 'file' } }]);
	mock.method(mongoose.connection, 'transaction', async (callback) => callback('session'));
	mock.method(Project, 'findOneAndUpdate', (_, update, opts) => ({ select() { return this; }, lean: async () => opts.session ? null : { _id: 'project' } }));
	const lookup = mock.method(ObsidianFile, 'findOneAndUpdate', async () => null);
	const unlink = mock.method(Note, 'updateOne', async () => ({ matchedCount: 1 }));
	await assert.rejects(syncTest.staleProjectItemBatch({ _id: 'conn', host_id: 'tenant', project: 'project' }, 1), { code: 'project_not_found' });
	assert.equal(lookup.mock.callCount(), 0);
	assert.equal(unlink.mock.callCount(), 0);
});

it('refuses unversioned linked Markdown type changes before deleting either projection', async () => {
	for (const [from, to, Original] of [['note', 'memory', Note], ['memory', 'note', Memory]]) {
		const file = { _id: 'file', [from]: 'record', path: 'Draft.md' };
		const remove = mock.method(Original, 'findOneAndDelete', async () => null);
		const markdown = to === 'note' ? 'Body without type' : '---\nstreamient_type: memory\n---\nBody';
		await assert.rejects(syncTest.projectMarkdownFile(file, markdown, 'owner', {}, undefined, true), { code: 'stale_record', status: 409 });
		assert.equal(remove.mock.callCount(), 0);
	}
});

it('retires abandoned revision-zero reservations only after rechecking the file and every binding in the transaction', async () => {
	const connection = { host_id: 'host', project: 'project', _id: 'conn' };
	const session = {};
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(session));
	mock.method(ObsidianFile, 'find', (scope) => {
		assert.equal(scope.revision, 0);
		assert.equal(scope.blob, null);
		assert.equal(scope.last_source, 'streamient');
		return { select() { return this; }, limit() { return this; }, lean: async () => ['orphan', 'bound', 'completed'].map((_id) => ({ _id })) };
	});
	mock.method(ObsidianFile, 'findOneAndUpdate', async (query, update, options) => {
		assert.equal(options.session, session);
		assert.equal(query.blob, null);
		assert.equal(query.revision, 0);
		return query._id === 'completed' ? null : query;
	});
	for (const Model of [Note, Memory, Url]) mock.method(Model, 'findOneAndUpdate', (query, update, options) => {
		assert.equal(options.session, session);
		assert.equal(query['obsidian_source.connection_id'], connection._id);
		return { select() { return this; }, lean: async () => Model === Url && query['obsidian_source.file_id'] === 'bound' ? { _id: 'owner' } : null };
	});
	const remove = mock.method(ObsidianFile, 'deleteOne', async (filter, options) => {
		assert.equal(options.session, session);
		assert.equal(filter._id, 'orphan');
		assert.equal(filter.revision, 0);
		assert.equal(filter.blob, null);
	});
	await syncTest.removeOrphanReservations(connection, 25);
	assert.equal(remove.mock.callCount(), 1);
});

it('blocks ordinary body writes if the first vault export binds the note without changing its version', async () => {
	const { updateNote } = await import('../services/note_service.js');
	const updatedAt = new Date();
	for (const channel of ['web', 'mcp']) for (const fields of [{ content: '<p>New</p>' }, { text_content: 'New' }]) {
		const record = { project: 'project', content: '', updatedAt };
		mock.method(Note, 'findOne', () => ({ select() { return this; }, lean: async () => ({ ...record }) }));
		const write = mock.method(Note, 'findOneAndUpdate', async (query) => {
			record.obsidian_source = { file_id: 'first-file' };
			assert.equal(query['obsidian_source.file_id'], null);
			if (channel === 'mcp') assert.deepEqual(query.updatedAt, updatedAt);
			return null;
		});
		if (channel === 'web') await assert.rejects(updateNote('tenant', 'note', fields, { channel }), { status: 409, code: 'markdown_required' });
		else assert.equal(await updateNote('tenant', 'note', fields, { channel, expected_updated_at: updatedAt.toISOString() }), null);
		assert.equal(write.mock.callCount(), 1);
	}
});

it('retries a failed destination save with the source Markdown, binding and trash in one transaction', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'streamient-move-'));
	const configBefore = { ...config.obsidian };
	t.after(async () => {
		Object.assign(config.obsidian, configBefore);
		await rm(dir, { recursive: true, force: true });
	});
	Object.assign(config.obsidian, { enabled: true, encryptionKey: 'a'.repeat(64), vaultsDir: dir });
	const id = () => new mongoose.Types.ObjectId();
	const tenant = 'tenant';
	const source = { host_id: tenant, _id: id(), project: id() };
	const destination = { host_id: tenant, _id: id(), project: id(), streamient_folder: 'Destination' };
	const blobs = [];
	mock.method(ObsidianBlob, 'findOne', (filter) => ({ lean: async () => blobs.find((blob) => filter._id ? blob._id.equals(filter._id) : blob.sha256 === filter.sha256) }));
	mock.method(ObsidianBlob, 'create', async (data) => {
		const blob = { ...data, _id: id() };
		blobs.push(blob);
		return blob;
	});
	const raw = '---\ntitle: Original\ncustom: preserve-me # keep this\n---\n# **Original body**\n';
	const blob = await storeBuffer(tenant, Buffer.from(raw), 'text/markdown');
	const item = { _id: id(), host_id: tenant, project: destination.project, updatedAt: new Date(), title: 'Moved', content: '<p>Lossy HTML</p>', obsidian_source: { connection_id: source._id, file_id: id(), export_pending: 'token' } };
	const original = { _id: item.obsidian_source.file_id, host_id: tenant, project: source.project, connection: source._id, note: item._id, path: 'Original.md', kind: 'markdown', blob: blob._id, revision: 3, modified_at: new Date() };
	mock.method(accountWork, 'acquire', async () => async () => {});
	mock.method(ObsidianConnection, 'findOne', (query) => ({ lean: async () => query._id ? source : destination }));
	mock.method(Note, 'findOneAndUpdate', () => ({ select() { return this; }, lean: async () => ({ ...item }) }));
	mock.method(Note, 'updateOne', async (filter, update, { session }) => {
		assert.equal(filter['obsidian_source.file_id'], original._id);
		assert.equal(filter['obsidian_source.connection_id'], source._id);
		assert.equal(filter['obsidian_source.export_pending'], 'token');
		assert.equal(filter.updatedAt, item.updatedAt);
		session.binding = update.$set.obsidian_source;
		return { matchedCount: 1 };
	});
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update, { session }) => {
		if (!update.$set) return ObsidianFile.hydrate(original);
		assert.equal(filter.revision, original.revision);
		assert.ok(original.blob.equals(filter.blob));
		assert.equal(update.$set.projection_detached, true);
		session.trashed = update.$set.in_trash;
		return { ...original, ...update.$set };
	});
	mock.method(ObsidianRevision, 'create', async (rows) => rows);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianChange, 'create', async (rows, { session }) => {
		session.changes.push(rows[0].operation);
		return rows;
	});
	const commits = [];
	mock.method(mongoose.connection, 'transaction', async (callback) => {
		const session = { changes: [] };
		const result = await callback(session);
		commits.push(session);
		return result;
	});
	let failed = false;
	mock.method(ObsidianFile.prototype, 'save', async function ({ session }) {
		assert.ok(session.binding.file_id.equals(this._id));
		assert.ok(session.trashed);
		assert.deepEqual(session.changes, ['trash']);
		if (!failed) {
			failed = true;
			throw new Error('Destination unavailable');
		}
		return this;
	});
	await assert.rejects(syncStreamientItem('note', item._id, tenant), /Destination unavailable/);
	assert.equal(commits.length, 0);
	const file = await syncStreamientItem('note', item._id, tenant);
	assert.equal(commits.length, 1);
	assert.deepEqual(commits[0].changes, ['trash', 'create']);
	assert.ok(destination._id.equals(file.connection));
	const markdown = (await readBlobBuffer(file.blob, tenant)).toString('utf8');
	assert.match(markdown, /custom: preserve-me # keep this/);
	assert.equal(syncTest.parsedMarkdown(markdown, file.path).body, '# **Original body**\n');
});

it('never replays stale exported Markdown over a newly detached source', async () => {
	const file = { _id: 'file', note: 'record', revision: 1, blob: 'old', path: 'Original.md', kind: 'markdown' };
	mock.method(ObsidianRevision, 'create', async (rows) => rows);
	const save = mock.method(ObsidianFile, 'findOneAndUpdate', async () => null);
	const publish = async (callback) => callback({});
	await assert.rejects(syncTest.commitFileAtomic({ _id: 'conn', host_id: 'tenant' }, file, 'update', { source: 'streamient', updateRecord: false }, publish), { code: 'stale_record' });
	assert.equal(save.mock.callCount(), 1);
});

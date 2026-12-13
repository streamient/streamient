import { beforeEach as beforeProject, afterEach as afterProject } from 'node:test';
import { mockActiveProject } from './helpers/active-project.js';
let restoreProject;
beforeProject(() => { restoreProject = mockActiveProject(); });
afterProject(() => { restoreProject(); });
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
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
import { __test as syncTest } from '../services/obsidian_sync_service.js';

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

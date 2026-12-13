import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import matter from 'gray-matter';
import { parseFrontmatter } from '../modules/markdown.js';
import { removeLinksForItem } from '../services/graph_service.js';
import mongoose from '../model/mongoose.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import { ObsidianChange } from '../model/obsidian_change.js';
import { AuditLog } from '../model/audit_log.js';
import { Project } from '../model/project.js';
import { getMongoCoordinator } from '../modules/cache.js';
import { relocateConnectionFolder, __test as sync } from '../services/obsidian_sync_service.js';
import { listRecords, getChanges } from '../services/mobile_service.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { GraphLink } from '../model/graph_link.js';
import { writeExportArchive } from '../services/export_service.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

afterEach(() => mock.restoreAll());

test('repeated folder A-B-A-B moves have unique revision IDs and roll back if change insertion fails', async () => {
	const connection = { _id: 'connection', host_id: 'tenant', project: 'project', enabled: true, streamient_folder: 'A', sequence: 0, async save() {} };
	let file = { _id: 'file', host_id: 'tenant', connection: 'connection', path: 'A/one.md', revision: 1 };
	let fail = false;
	const changes = [];
	const session = {};
	const previousDb = mongoose.connection.db;
	mongoose.connection.db = { collection: () => ({}) };
	const coordinator = getMongoCoordinator();
	mongoose.connection.db = previousDb;
	mock.method(coordinator, 'acquireLock', async () => ({}));
	mock.method(coordinator, 'releaseLock', async () => {});
	mock.method(Project, 'findOneAndUpdate', () => ({ select() { return this; }, lean: async () => ({ _id: 'project' }) }));
	mock.method(Project, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianConnection, 'findOne', async () => connection);
	mock.method(ObsidianConnection, 'exists', async () => false);
	mock.method(ObsidianFile, 'exists', async () => false);
	mock.method(ObsidianFile, 'find', (query) => ({ sort() { return this; }, limit() { return this; }, select() { return this; }, lean: async () => query._id ? [] : [{ ...file }] }));
	mock.method(ObsidianFile, 'countDocuments', async () => 0);
	mock.method(ObsidianFile, 'findOneAndUpdate', async (query, update, options) => {
		assert.equal(options.session, session);
		assert.equal(query.revision, file.revision);
		assert.equal(query.host_id, 'tenant');
		Object.assign(file, update.$set);
		file.revision++;
		return { ...file };
	});
	mock.method(ObsidianConnection, 'findOneAndUpdate', async (_query, _update, options) => { assert.equal(options.session, session); return { sequence: connection.sequence + 1 }; });
	mock.method(ObsidianChange, 'create', async (rows, options) => { assert.equal(options.session, session); if (fail) throw new Error('change failed'); changes.push(rows[0]); return rows; });
	mock.method(AuditLog, 'create', async () => ({}));
	mock.method(mongoose.connection, 'transaction', async (callback) => {
		const before = { ...file };
		try { return await callback(session); } catch (err) { file = before; throw err; }
	});
	for (const folder of ['B', 'A', 'B']) assert.equal((await relocateConnectionFolder('tenant', 'connection', { streamient_folder: folder })).moved, 1);
	assert.deepEqual(changes.map((change) => change.operation_id), ['streamient:folder:file:2:B', 'streamient:folder:file:3:A', 'streamient:folder:file:4:B']);
	fail = true;
	await assert.rejects(relocateConnectionFolder('tenant', 'connection', { streamient_folder: 'A' }), /change failed/);
	assert.equal(file.path, 'B/one.md');
	assert.equal(file.revision, 4);
});

test('sync frontmatter parsing preserves content without growing the gray-matter cache', () => {
	const before = Object.keys(matter.cache);
	for (let i = 0; i < 10; i++) {
		const parsed = sync.parsedMarkdown(`---\ntitle: Unique ${i}\n---\nBody ${i}`, 'one.md');
		assert.equal(parsed.title, `Unique ${i}`);
		assert.ok(sync.itemMarkdown('note', { title: `Changed ${i}` }, `---\ntitle: Original ${i}\n---\nPreserved body`).includes('Preserved body'));
	}
	assert.deepEqual(Object.keys(matter.cache), before);
});

test('mobile lists and changes project bounded body previews in MongoDB', async () => {
	const previewFields = [[Note, ['text_content', 'content']], [Memory, ['content']], [Url, ['description', 'text_content']], [Email, ['text_content', 'attachment_text_content']]];
	const reads = [];
	for (const [Model, fields] of previewFields) mock.method(Model.collection, 'find', (filter, options) => {
		const { projection, sort, limit } = options;
		assert.equal(projection.updatedAt, 1);
		assert.equal(projection.in_trash, 1);
		assert.equal(projection.html_content, undefined);
		assert.equal(projection.attachments, undefined);
		for (const field of fields) assert.deepEqual(projection[field], { $substrCP: [{ $ifNull: [`$${field}`, ''] }, 0, 4096] });
		reads.push({ filter, sort, limit });
		return { toArray: async () => [] };
	});
	assert.deepEqual((await listRecords('tenant', { limit: 2 })).records, []);
	const cursor = Buffer.from(JSON.stringify({ updated_at: new Date().toISOString(), id: '000000000000000000000000' })).toString('base64url');
	assert.deepEqual((await getChanges('tenant', { cursor, limit: 2 })).changes, []);
	assert.equal(reads.length, 10);
	assert.ok(reads.slice(0, 4).every(({ filter, sort, limit }) => filter.in_trash.$ne === true && sort.updatedAt === -1 && limit === 3));
	assert.ok(reads.slice(4).every(({ filter, sort, limit }) => filter.in_trash === undefined && (sort.updatedAt === 1 || sort.git_imported_at === 1) && limit === 3));
	assert.equal(reads.filter(({ sort }) => sort.git_imported_at === 1).length, 2);
});

test('account export excludes trash for all four record models and scopes all archive queries', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'streamient-export-audit-'));
	t.after(() => fs.rm(directory, { recursive: true }));
	const queries = [];
	for (const Model of [Note, Memory, Url, Email, GraphLink]) mock.method(Model, 'find', (filter) => {
		queries.push({ Model, filter });
		return { lean() { return this; }, cursor() { return { async *[Symbol.asyncIterator]() {}, async close() {} }; } };
	});
	await writeExportArchive(path.join(directory, 'archive.zip'), 'tenant');
	assert.equal(queries.length, 5);
	for (const { Model, filter } of queries) {
		assert.equal(filter.host_id, 'tenant');
		if (Model !== GraphLink) assert.equal(filter.in_trash, false);
	}
});

test('sync parsers accept data only and reject executable frontmatter', () => {
	assert.equal(parseFrontmatter('---yaml\ntitle: Note\n---\nBody').data.title, 'Note');
	for (const language of ['js', 'javascript', 'JavaScript']) {
		assert.throws(() => parseFrontmatter('---' + language + '\n{}\n---\nBody'), /Unsupported Markdown frontmatter language/);
	}
});

test('sync trash removes links from both directions inside the caller transaction', async () => {
	const session = {};
	const remove = mock.method(GraphLink, 'deleteMany', async () => ({ deletedCount: 1 }));
	await removeLinksForItem('tenant', 'source', session);
	assert.deepEqual(remove.mock.calls[0].arguments, [{ host_id: 'tenant', $or: [{ source_id: { $in: ['source'] } }, { target_id: { $in: ['source'] } }] }, { session }]);
});

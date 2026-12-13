import { it } from 'node:test';
import assert from 'node:assert/strict';
import Typesense from 'typesense';
import config from '../config.js';
import { Note } from '../model/note.js';
import { Email } from '../model/email.js';
import { Project } from '../model/project.js';
import { Url } from '../model/url.js';
import { Memory } from '../model/memory.js';
import { accountWork } from '../modules/tenancy.js';
import mobileRouter from '../routes/mobile_api.js';
import { getChanges, getRecord, listProjects, listRecords, reconcileRecords, searchRecords } from '../services/mobile_service.js';
import { updateNote } from '../services/note_service.js';
import { updateMemory } from '../services/memory_service.js';
import { mockActiveProject } from './helpers/active-project.js';

const id = '507f1f77bcf86cd799439011';
const project = '507f1f77bcf86cd799439012';
const host = 'mobile-contract-test';

it('returns deletion keys with the stored record version in mobile changes', async (t) => {
	const updatedAt = new Date('2026-10-24T00:00:00Z');
	t.mock.method(Note.collection, 'find', (query) => {
		assert.equal(query.host_id, host);
		assert.equal(query.in_trash, undefined);
		return { toArray: async () => query.git_imported_at ? [] : [{ _id: id, project, in_trash: true, updatedAt }] };
	});
	const cursor = Buffer.from(JSON.stringify({ id, updated_at: '2026-10-23T00:00:00Z' })).toString('base64url');
	const result = await getChanges(host, { cursor, type: 'notes' });
	assert.deepEqual(result.changes, [{ action: 'delete', key: `notes:${id}`, updated_at: updatedAt.toISOString() }]);
	assert.equal(JSON.parse(Buffer.from(result.next_cursor, 'base64url')).updated_at, updatedAt.toISOString());
});

it('requires a mobile edit version and rejects changed, trashed, and deleted records', async (t) => {
	t.after(mockActiveProject());
	let existing = { _id: id, project, updatedAt: new Date('2100-01-01T00:00:00.000Z') };
	t.mock.method(Note, 'findOne', () => ({ select() { return this; }, lean: async () => existing }));
	const write = t.mock.method(Note, 'findOneAndUpdate', async (filter, update, options) => {
		assert.deepEqual(filter, { _id: id, host_id: host, updatedAt: new Date(version), in_trash: { $ne: true }, 'obsidian_source.file_id': null });
		assert.ok(update.$set.updatedAt > filter.updatedAt);
		assert.equal(options.timestamps, false);
		return null;
	});
	const version = existing.updatedAt.toISOString();
	const handler = mobileRouter.stack.find(({ route }) => route?.path === '/notes/:id' && route.methods.put).route.stack.at(-1).handle;
	async function put(body) {
		const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
		await handler({ host_id: host, params: { id }, headers: {}, body }, response);
		return response;
	}

	assert.equal((await put({ content: 'draft' })).statusCode, 400);
	assert.equal(write.mock.callCount(), 0);
	for (const record of [{ ...existing, updatedAt: new Date('2100-01-02') }, { ...existing, in_trash: true }, null]) {
		existing = record;
		const result = await put({ content: 'draft', expected_updated_at: version });
		assert.equal(result.statusCode, 409);
		assert.equal(result.body.code, 'stale_record');
	}
	assert.equal(write.mock.callCount(), 2);
});

it('marks linked note details read-only and rejects mobile writes to them', async (t) => {
	t.after(mockActiveProject());
	const record = { _id: id, project, content: '<p>Linked note</p>', obsidian_source: { file_id: 'file' } };
	t.mock.method(Note, 'findOne', () => ({ select() { return this; }, lean: async () => record }));
	assert.equal((await getRecord(host, 'notes', id)).metadata.editable, false);
	await assert.rejects(updateNote(host, id, { title: 'Attempt' }, { channel: 'mobile' }), { status: 409, code: 'markdown_required' });
	delete record.obsidian_source;
	assert.equal((await getRecord(host, 'notes', id)).metadata.editable, true);
});

it('fails linked Markdown edits when the vault sync cannot write', async (t) => {
	t.after(mockActiveProject());
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const previous = config.obsidian.enabled;
	config.obsidian.enabled = false;
	t.after(() => { config.obsidian.enabled = previous; });
	const record = { _id: id, project, obsidian_source: { file_id: 'unavailable-file' } };
	for (const [Model, update] of [[Note, updateNote], [Memory, updateMemory]]) {
		const read = t.mock.method(Model, 'findOne', () => ({ select() { return this; }, lean: async () => record }));
		await assert.rejects(update(host, id, { markdown_content: '# Unsaved content' }), { status: 409, code: 'obsidian_sync_unavailable' });
		assert.equal(read.mock.callCount(), 1);
	}
});

it('queries only the selected collections and fills the requested mobile search limit with unique records', async (t) => {
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const searches = [];
	const previous = Typesense.Client;
	Typesense.Client = class {
		collections() {
			return { retrieve: async () => ({ fields: [] }), update: async () => {} };
		}

		multiSearch = { perform: async (request) => {
			searches.push(...request.searches);
			return { results: request.searches.map(({ per_page }) => ({
				found: per_page, grouped_hits: Array.from({ length: per_page }, (_, i) => ({
					hits: [{ document: { id: `chunk-${i}`, source_id: `source-${i}`, title: `Memory ${i}` } }],
				})),
			})) };
		} };
	};
	t.after(() => { Typesense.Client = previous; });

	const output = await searchRecords(host, 'query', { type: 'memory,memories', limit: '34', projectId: project });
	assert.equal(searches.length, 1);
	assert.match(searches[0].collection, new RegExp(`memory_${host}$`));
	assert.match(searches[0].filter_by, /project_id:=/);
	assert.equal(searches[0].per_page, 34);
	assert.equal(searches[0].group_by, 'source_id');
	assert.equal(searches[0].group_limit, 1);
	assert.equal(output.found, 34);
	assert.ok(output.results.every((result) => result.type === 'memories'));
	assert.equal(new Set(output.results.map((result) => result.id)).size, 34);

	assert.deepEqual(await searchRecords(host, 'query', { type: 'email', includeEmails: false }), { results: [], found: 0 });
	assert.equal(searches.length, 1);
});

it('deduplicates aliases and rejects unknown or mixed invalid type filters before querying', async (t) => {
	const cursor = Buffer.from(JSON.stringify({ id, updated_at: '2026-10-23T00:00:00Z' })).toString('base64url');
	const notes = t.mock.method(Note.collection, 'find', (query) => ({ toArray: async () => query.git_imported_at ? [] : [{ _id: id, project, updatedAt: new Date() }] }));
	assert.equal((await listRecords(host, { type: 'Note, notes,NOTE' })).records.length, 1);
	assert.equal(notes.mock.callCount(), 1);
	assert.equal((await getChanges(host, { type: 'Note, notes,NOTE', cursor })).changes.length, 1);
	assert.equal(notes.mock.callCount(), 3);
	for (const type of ['unknown', 'note,bogus', 'constructor', 'all,invalid']) {
		await assert.rejects(listRecords(host, { type }), { status: 400 });
		await assert.rejects(getChanges(host, { type, cursor }), { status: 400 });
		await assert.rejects(searchRecords(host, 'query', { type }), { status: 400 });
		await assert.rejects(getRecord(host, type, id), { status: 400 });
	}
	assert.equal(notes.mock.callCount(), 3);
});

it('returns 400 for invalid or overflowing dates in either mobile cursor', async () => {
	for (const updated_at of ['nonsense', '2026-02-31T00:00:00Z', '2100-11-15T99:00:00.000Z', {}, 42]) {
		const cursor = Buffer.from(JSON.stringify({ id, updated_at })).toString('base64url');
		for (const path of ['/records', '/records/changes']) {
			const handler = mobileRouter.stack.find(({ route }) => route?.path === path).route.stack.at(-1).handle;
			const res = { status(code) { this.statusCode = code; return this; }, json() {} };
			await handler({ host_id: host, query: { cursor } }, res);
			assert.equal(res.statusCode, 400);
		}
	}
});

it('checks only requested active keys in the tenant and project, excluding disabled email access', async (t) => {
	const gone = '507f1f77bcf86cd799439099';
	const keys = [`notes:${id}`, `notes:${gone}`, `memories:${id}`, `emails:${id}`, `notes:${id}`];
	const notes = t.mock.method(Note.collection, 'find', (query, { projection }) => {
		assert.equal(query.host_id, host);
		assert.equal(String(query.project), project);
		assert.deepEqual(query.in_trash, { $ne: true });
		assert.deepEqual(query._id.$in.map(String), [id, gone]);
		assert.deepEqual(projection, { _id: 1 });
		return { toArray: async () => [{ _id: id }] };
	});
	t.mock.method(Memory.collection, 'find', () => ({ toArray: async () => [] }));
	t.mock.method(Email, 'find', () => assert.fail('email access is disabled'));
	assert.deepEqual(await reconcileRecords(host, project, keys, { includeEmails: false }), { missing: keys.slice(1, 4) });
	for (const invalid of [[], Array(101).fill(keys[0]), ['bad'], [`unknown:${id}`], [`notes:${id}:extra`], [{ $ne: '' }]]) {
		await assert.rejects(reconcileRecords(host, project, invalid), { status: 400 });
	}
	await assert.rejects(reconcileRecords(host, null, keys), { status: 400 });
	assert.equal(notes.mock.callCount(), 1);
});

it('paginates historical Git imports by publication time alongside updated records', async (t) => {
	const published = new Date('2026-12-01T14:00:00Z');
	const historical = new Date('2020-03-01T00:00:00Z');
	const edited = new Date(published.getTime() + 1);
	const ids = [id, project, '507f1f77bcf86cd799439013'];
	for (const [Model, index] of [[Note, 0], [Memory, 1]]) {
		assert.ok(Model.schema.indexes().some(([keys]) => keys.host_id && keys.git_imported_at && keys._id));
		t.mock.method(Model.collection, 'find', (query, { sort, limit, projection }) => {
			assert.equal(query.host_id, host);
			assert.equal(limit, 2);
			const time = sort.git_imported_at ? 'git_imported_at' : 'updatedAt';
			assert.deepEqual(sort, { [time]: 1, _id: 1 });
			assert.equal(projection[time], 1);
			assert.deepEqual(query.$or[0][time].$gt, query.$or[1][time]);
			let docs;
			if (time === 'git_imported_at') {
				assert.deepEqual(query.$expr, { $gt: ['$git_imported_at', '$updatedAt'] });
				docs = [{ _id: ids[index], project, updatedAt: historical, git_imported_at: published }];
			} else {
				assert.ok(query.$expr.$lte);
				docs = index ? [] : [{ _id: ids[2], project, updatedAt: edited }];
			}
			const cursor = query.$or[1];
			return { toArray: async () => docs.filter((doc) => doc[time] > cursor[time] || (+doc[time] === +cursor[time] && doc._id > String(cursor._id.$gt))) };
		});
	}
	let cursor = Buffer.from(JSON.stringify({ id, updated_at: '2026-11-01T00:00:00Z' })).toString('base64url');
	for (const [index, expected] of ids.entries()) {
		const result = await getChanges(host, { type: 'notes,memory', cursor, limit: 1 });
		assert.equal(result.changes.length, 1);
		assert.equal(result.changes[0].record.id, expected);
		assert.equal(result.changes[0].record.updated_at, (index < 2 ? historical : edited).toISOString());
		assert.equal(result.has_more, index < 2);
		cursor = result.next_cursor;
		assert.equal(JSON.parse(Buffer.from(cursor, 'base64url')).updated_at, (index < 2 ? published : edited).toISOString());
	}
});

it('does not count emails on projects with email access disabled', async (t) => {
	t.mock.method(Project.collection, 'find', () => ({ toArray: async () => [{ _id: project }] }));
	for (const Model of [Note, Memory, Url]) t.mock.method(Model, 'aggregate', async () => []);
	t.mock.method(Email, 'aggregate', () => assert.fail('email counts must not run'));
	const projects = await listProjects(host, { includeEmails: false });
	assert.deepEqual(projects[0].counts, { notes: 0, memories: 0, urls: 0 });
});

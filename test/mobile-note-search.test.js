import { it } from 'node:test';
import assert from 'node:assert/strict';
import Typesense from 'typesense';
import config from '../config.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { accountWork } from '../modules/tenancy.js';
import mobileRouter from '../routes/mobile_api.js';
import { getChanges, getRecord, searchRecords } from '../services/mobile_service.js';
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
		return { toArray: async () => [{ _id: id, project, in_trash: true, updatedAt }] };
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
				grouped_hits: Array.from({ length: per_page }, (_, i) => ({
					hits: [{ document: { id: `chunk-${i}`, source_id: `source-${i}`, title: `Memory ${i}` } }],
				})),
			})) };
		} };
	};
	t.after(() => { Typesense.Client = previous; });

	const output = await searchRecords(host, 'query', { type: 'memories', limit: '34', projectId: project });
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

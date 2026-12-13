import assert from 'node:assert/strict';
import test from 'node:test';
import api from '../routes/api.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { accountWork } from '../modules/tenancy.js';
import { Url } from '../model/url.js';
import { Export } from '../model/export.js';
import { Email } from '../model/email.js';
import { updateNote } from '../services/note_service.js';
import { updateMemory } from '../services/memory_service.js';
import { updateUrl } from '../services/url_service.js';
import { SearchResults } from '../modules/search_results.js';
import { mockTenantWork } from './helpers/tenant-work.js';
import { mockActiveProject } from './helpers/active-project.js';

const host = 'mcp-record-api';
const id = '507f1f77bcf86cd799439011';

async function request(method, path, overrides = {}) {
	const handler = api.stack.find(({ route }) => route?.path === path && route.methods[method]).route.stack.at(-1).handle;
	const res = { statusCode: 200, once() {}, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; } };
	const req = { host_id: host, userId: 'agent', authMethod: 'mcp-bridge', headers: { 'x-mcp-client': 'test' }, params: { id }, query: { mcp: 'true' }, ...overrides };
	try {
		await handler(req, res);
	} catch (err) {
		if (!err.status) throw err;
		api.stack.at(-1).handle(err, req, res);
	}
	return res;
}

test('chat and counts require the same email permission as knowledge search even on self-hosted servers', async (t) => {
	for (const model of [Note, Memory, Url]) t.mock.method(model, 'aggregate', async () => []);
	const counts = t.mock.method(Email, 'aggregate', async () => [{ _id: id, count: 3 }]);
	const access = [];
	t.mock.method(SearchResults.prototype, 'list', async function () {
		access.push(this.includeEmails);
		return { total: 0, items: [] };
	});
	for (const allowed of [false, true]) {
		const oauthScopes = allowed ? 'mcp:read mcp:write mcp:email' : 'mcp:read mcp:write';
		const result = await request('get', '/counts', { oauthScopes });
		assert.equal(result.body[id]?.emails, allowed ? 3 : undefined);
		assert.equal(counts.mock.callCount(), Number(allowed));
		const chat = await request('post', '/chat', { oauthScopes, body: { query: 'type:email invoices' } });
		assert.equal(chat.statusCode, 200);
		assert.equal(access.at(-1), allowed);
	}
});

for (const [model, edit] of [[Note, updateNote], [Memory, updateMemory], [Url, updateUrl]]) {
	test(edit.name + ' rejects an empty edit and guards both reads and writes against trash', async (t) => {
		t.after(mockActiveProject());
		let active = true;
		t.mock.method(model, 'findOne', (filter) => {
			assert.deepEqual(filter, { _id: id, host_id: host, in_trash: { $ne: true } });
			return { select() { return this; }, lean: async () => active ? { project: id } : null };
		});
		const write = t.mock.method(model, 'findOneAndUpdate', async (filter) => {
			assert.deepEqual(filter.in_trash, { $ne: true });
			return null;
		});
		await assert.rejects(edit(host, id, {}, { channel: 'mcp' }), { status: 400 });
		assert.equal(write.mock.callCount(), 0);
		assert.equal(await edit(host, id, { title: 'deleted while editing' }), null);
		active = false;
		assert.equal(await edit(host, id, { title: 'already deleted' }), null);
		assert.equal(write.mock.callCount(), 1);
	});
}

test('formatted notes reject text-only changes and ordinary text edits cannot race an HTML update', async (t) => {
	t.after(mockActiveProject());
	const note = { project: id, content: '<p>old</p>' };
	t.mock.method(Note, 'findOne', () => ({ select() { return this; }, lean: async () => note }));
	const write = t.mock.method(Note, 'findOneAndUpdate', async () => null);
	await assert.rejects(updateNote(host, id, { text_content: 'new' }), { status: 400, code: 'note_content_required' });
	assert.equal(write.mock.callCount(), 0);
	note.content = '';
	await updateNote(host, id, { text_content: 'new' });
	assert.deepEqual(write.mock.calls[0].arguments[0].content, { $in: ['', null] });
	await updateNote(host, id, { content: '<p>new</p>' });
	assert.equal(write.mock.calls[1].arguments[1].$set.text_content, 'new');
	const paired = { content: '<p>Latest</p>', text_content: 'Explicit' };
	await updateNote(host, id, paired, { channel: 'mcp' });
	assert.equal(write.mock.calls[2].arguments[1].$set.text_content, 'Latest');
	await updateNote(host, id, paired, { channel: 'web' });
	assert.equal(write.mock.calls[3].arguments[1].$set.text_content, 'Explicit');
});

test('URL duplicate responses omit the body and windowed URL reads select only requested Unicode characters', async (t) => {
	t.after(mockActiveProject());
	const url = 'https://example.com/path?q=' + 'v'.repeat(3000);
	const existing = { _id: id, url, normalized_url: url, project: id, title: 'Saved', tags: Array(1000).fill('tag'), is_indexed: false, text_content: 'x'.repeat(250000) };
	t.mock.method(Url, 'findOne', (filter) => {
		assert.deepEqual(filter.in_trash, { $ne: true });
		if (filter.$or) return existing;
		return { select(fields) {
			assert.deepEqual(fields.text_content.$substrCP, [{ $ifNull: ['$text_content', ''] }, 1, 1]);
			return { lean: async () => ({ _id: id, total_chars: 3, text_content: '😀', description: 'd'.repeat(250000) }) };
		} };
	});
	const saved = await request('post', '/urls', { body: { project: id, url, title: 'Ignored' } });
	assert.equal(saved.body.duplicate, true);
	assert.equal(saved.body.url.title, 'Saved');
	assert.equal(saved.body.url.metadata_truncated, true);
	assert.equal(saved.body.url.url, undefined);
	assert.equal(saved.body.url.tags.length, 20);
	assert.equal(saved.body.url.is_indexed, false);
	assert.ok(JSON.stringify(saved.body).length < 500);
	const result = await request('get', '/urls/:id', { query: { mcp: 'true', offset: '1', limit: '1' } });
	const { description, ...fields } = result.body.url;
	assert.equal(description.length, 400);
	assert.deepEqual(fields, { _id: id, text_content: '😀', offset: 1, total_chars: 3, has_more: true, next_offset: 2, metadata_truncated: true });
});

test('explicit URL metadata reads preserve all editable fields with a bounded text window', async (t) => {
	const record = { _id: id, title: 'T'.repeat(410), description: 'D'.repeat(500), tags: Array.from({ length: 25 }, (_, i) => 'tag' + i), total_chars: 3000, text_content: 'x' };
	t.mock.method(Url, 'findOne', () => ({ select: () => ({ lean: async () => record }) }));
	const query = { mcp: 'true', limit: '1' };
	const compact = (await request('get', '/urls/:id', { query })).body.url;
	assert.equal(compact.tags.length, 20);
	assert.equal(compact.metadata_truncated, true);
	const full = (await request('get', '/urls/:id', { query: { ...query, full_metadata: 'true' } })).body.url;
	assert.deepEqual(full, { ...record, offset: 0, next_offset: 1, has_more: true });
});

test('manual resync does not delete pages when the crawl cannot start', async (t) => {
	t.mock.method(Url, 'findOne', () => ({ lean: async () => ({ _id: id, host_id: host, url: 'https://example.org', crawl_enabled: true }) }));
	const start = t.mock.method(accountWork, 'acquire', async () => { throw new Error('unavailable'); });
	const reply = await request('post', '/urls/:id/resync');
	assert.equal(start.mock.callCount(), 1);
	assert.equal(reply.body.deleted_pages, 0);
});

test('guarded URL writes reject missing, invalid and stale versions before triggering crawl changes', async (t) => {
	t.after(mockActiveProject());
	const path = '/urls/:id/guarded';
	for (const expected_updated_at of [undefined, null, '1', 'invalid']) {
		assert.equal((await request('put', path, { body: { expected_updated_at, title: 'Denied' } })).statusCode, 400);
	}
	const version = '2099-01-01T00:00:00.000Z';
	t.mock.method(Url, 'findOne', () => ({ select() { return this; }, lean: async () => ({ project: id, crawl_enabled: true }) }));
	const write = t.mock.method(Url, 'findOneAndUpdate', async () => null);
	const result = await request('put', path, { body: { expected_updated_at: version, crawl_enabled: false } });
	assert.equal(result.statusCode, 409);
	assert.equal(result.body.code, 'stale_record');
	const [filter, update, options] = write.mock.calls[0].arguments;
	assert.deepEqual(filter.updatedAt, new Date(version));
	assert.equal(update.$set.updatedAt.getTime(), Date.parse(version) + 1);
	assert.equal(options.timestamps, false);
	assert.equal(update.$set.crawl_partial, false);
	assert.equal(update.$set.crawl_resync, null);
	assert.ok(update.$set.crawl_step);
});

test('MCP read limits reject invalid values before contacting storage', async () => {
	for (const [path, args] of [['/notes/:id', { offset: '-1' }], ['/memories/:id', { limit: '0' }], ['/emails/:id', { offset: '1.5' }], ['/urls/:id', { limit: '20001' }], ['/emails/:id/thread', { page: '0' }], ['/emails/:id/thread', { limit: '51' }], ['/graph', { node_limit: '101' }], ['/graph', { edge_limit: '-1' }]]) {
		assert.equal((await request('get', path, { query: { ...args, mcp: 'true' } })).statusCode, 400);
	}
});

test('guarded deletes check a valid timestamp, tenant and active state in the write', async t => {
	t.after(mockTenantWork());
	const expected_updated_at = '2026-12-12T12:30:00.123Z';
	for (const [name, Model] of [['notes', Note], ['memories', Memory], ['emails', Email], ['urls', Url]]) {
		const path = '/' + name + '/:id/guarded';
		const write = t.mock.method(Model, 'findOneAndUpdate', async () => null);
		for (const query of [{}, { expected_updated_at: 'yesterday' }]) assert.equal((await request('delete', path, { query })).statusCode, 400);
		assert.equal(write.mock.callCount(), 0);
		const response = await request('delete', path, { query: { expected_updated_at } });
		assert.equal(response.statusCode, 409);
		assert.equal(response.body.code, 'stale_record');
		assert.deepEqual(write.mock.calls[0].arguments[0], { _id: id, host_id: host, in_trash: { $ne: true }, updatedAt: new Date(expected_updated_at) });
	}
});

test('MCP note and memory reads and lists bound metadata and preserve pagination', async t => {
	for (const [name, field, Model] of [['notes', 'note', Note], ['memories', 'memory', Memory]]) {
		const row = { _id: id, title: 'x'.repeat(5000), tags: Array(40).fill('tag') };
		t.mock.method(Model, 'findOne', () => ({ select() { return this; }, lean: async () => ({ ...row, text_content: '', total_chars: 2 }) }));
		const result = await request('get', '/' + name + '/:id', { query: { mcp: 'true', offset: '5', limit: '2', include_markdown: 'true' } });
		assert.equal(result.body[field].text_content, '');
		assert.equal(result.body[field].next_offset, null);
		assert.equal(result.body[field].metadata_truncated, true);
		const query = { select() { return this; }, sort() { return this; }, limit() { return this; }, skip() { return this; }, lean: async () => Array(50).fill(row) };
		if (Model === Note) t.mock.method(Model, 'find', () => query);
		else t.mock.method(Model, 'aggregate', pipeline => {
			assert.deepEqual(pipeline.at(-1).$project, { title: 1, project: 1, tags: 1, source: 1, updatedAt: 1 });
			return query.lean();
		});
		const list = await request('get', '/' + name);
		assert.equal(list.body[name][0].title.length, 400);
		assert.equal(list.body[name][0].tags.length, 20);
		assert.equal(list.body[name][0].metadata_truncated, true);
	}
});

test('pending note exports return current text without stale Markdown or internal tokens', async (t) => {
	t.mock.method(Note, 'findOne', () => ({
		select(fields) {
			assert.equal(fields, '+obsidian_source.export_pending');
			return { lean: async () => ({ _id: id, text_content: 'Current', obsidian_source: { file_id: id, export_pending: 'private' } }) };
		},
	}));
	const { body: { note } } = await request('get', '/notes/:id', { query: { mcp: 'true', include_markdown: 'true' } });
	assert.equal(note.text_content, 'Current');
	assert.match(note.sync_warning, /pending/);
	assert.equal(note.markdown_content, undefined);
	assert.deepEqual(note.obsidian_source, { file_id: id });
});

test('MCP retries of a trashed email report a conflict for both receipt formats', async (t) => {
	t.after(mockActiveProject());
	t.after(mockTenantWork());
	t.mock.method(Email, 'findOneAndUpdate', async () => ({ value: { project: id, in_trash: true }, lastErrorObject: { updatedExisting: true } }));
	for (const return_full of ['true', 'false']) {
		const result = await request('post', '/emails', { query: { mcp: 'true', return_full }, body: { project: id, parsed_email: { message_id: '<retry@example.com>', subject: 'Retry' } } });
		assert.equal(result.statusCode, 409);
		assert.equal(result.body.code, 'email_in_trash');
	}
});

test('edit and delete guards reject invalid dates and sub-millisecond version precision consistently', async () => {
	for (const expected_updated_at of ['1', '2026-02-30T12:00:00Z', '2026-12-01T12:00:00.123456Z', '2026-12-01T12:00:00+02:00']) {
		for (const path of ['/notes/:id', '/memories/:id']) {
			const route = api.stack.find(layer => layer.route?.path === path && layer.route.methods.put).route;
			const validate = route.stack[0].handle;
			const res = { status(code) { this.code = code; return this; }, json() {} };
			validate({ body: { expected_updated_at } }, res, () => assert.fail('invalid version reached the update'));
			assert.equal(res.code, 400);
		}
		assert.equal((await request('put', '/urls/:id/guarded', { body: { expected_updated_at } })).statusCode, 400);
		assert.equal((await request('delete', '/notes/:id/guarded', { query: { expected_updated_at } })).statusCode, 400);
	}
});

test('repeated disabled crawl requests skip page cleanup and reject stale no-ops', async t => {
	t.after(mockActiveProject());
	const version = '2026-12-01T12:00:00.000Z';
	t.mock.method(Url, 'findOne', filter => ({ lean: async () => filter.updatedAt.toISOString() === version ? { _id: id, project: id, crawl_enabled: false, updatedAt: new Date(version) } : null }));
	t.mock.method(Url, 'findOneAndUpdate', () => assert.fail('repeated state was rewritten'));
	const save = expected_updated_at => request('put', '/urls/:id/guarded', { body: { crawl_enabled: false, expected_updated_at } });
	const reply = await save(version);
	assert.equal(reply.statusCode, 200);
	assert.equal(reply.body.url.crawl_enabled, false);
	assert.equal('deleted_pages' in reply.body, false);
	assert.equal((await save('2026-11-01T12:00:00Z')).statusCode, 409);
});

test('MCP chat trims results before transport and leaves the regular API intact', async (t) => {
	const row = { id, _type: 'notes', title: 'test', text_content: 'x'.repeat(3000) };
	t.mock.method(SearchResults.prototype, 'list', async () => ({ total: 10, items: Array(10).fill(row) }));
	const body = { query: 'tag:qa' };
	const mcp = await request('post', '/chat', { body });
	const full = await request('post', '/chat', { body, headers: {} });
	assert.ok(mcp.body.mcp_retrieval_version);
	assert.deepEqual(mcp.body.results[0].read_args, { id });
	assert.equal(full.body.results[0].text_content, row.text_content);
	assert.ok(JSON.stringify(mcp.body.results).length < JSON.stringify(full.body.results).length / 4);
});

test('export status withholds stale links and only confirms recorded email sends', async (t) => {
	const doc = { status: 'ready', token: 'secret' };
	t.mock.method(Export, 'findOne', () => ({ sort: () => ({ lean: async () => doc }) }));
	const status = async () => (await request('get', '/export/status')).body;
	assert.deepEqual(await status(), { status: 'expired' });
	doc.expires_at = new Date(Date.now() - 1);
	assert.deepEqual(await status(), { status: 'expired' });
	doc.expires_at = new Date(Date.now() + 60000);
	assert.equal((await status()).token, 'secret');
	assert.equal((await status()).email_sent, false);
	doc.email_sent_at = new Date();
	assert.equal((await status()).email_sent, true);
});

test('conversation routes reject invalid ids and pages before fetching history', async () => {
	const path = '/chat/conversations/:id/messages';
	assert.equal((await request('get', path, { query: { page: '0' } })).statusCode, 400);
	assert.equal((await request('get', path)).statusCode, 400);
	assert.equal((await request('delete', '/chat/conversations/:id')).statusCode, 400);
});

test('compact browser search keeps rows, counts and HTML while API callers retain grouped results', async (t) => {
	t.mock.method(SearchResults.prototype, 'list', async () => {
		const item = { id, title: 'Example', type: 'notes', actions: [], tags: [] };
		return { total: 1, items: [item], results: { notes: { hits: [{ document: item }] } } };
	});
	const path = '/search/results';
	const handler = api.stack.find(({ route }) => Array.isArray(route?.path) && route.path.includes(path)).route.stack.at(-1).handle;
	for (const compact of [true, false]) {
		const res = { json(data) { this.body = data; } };
		await handler({ path, host_id: host, body: { compact }, headers: {} }, res);
		assert.equal('results' in res.body, !compact);
		assert.equal(res.body.total, 1);
		assert.equal(res.body.items[0].id, id);
		assert.match(res.body.html, /Example/);
	}
});

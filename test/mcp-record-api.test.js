import assert from 'node:assert/strict';
import test from 'node:test';
import api from '../routes/api.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { updateNote } from '../services/note_service.js';
import { updateMemory } from '../services/memory_service.js';
import { updateUrl } from '../services/url_service.js';
import { SearchResults } from '../modules/search_results.js';
import { mockActiveProject } from './helpers/active-project.js';

const host = 'mcp-record-api';
const id = '507f1f77bcf86cd799439011';

async function request(method, path, overrides = {}) {
	const handler = api.stack.find(({ route }) => route?.path === path && route.methods[method]).route.stack.at(-1).handle;
	const res = { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; } };
	await handler({ host_id: host, userId: 'agent', authMethod: 'mcp-bridge', headers: { 'x-mcp-client': 'test' }, params: { id }, query: { mcp: 'true' }, ...overrides }, res);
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
});

test('URL duplicate responses omit the body and windowed URL reads select only requested Unicode characters', async (t) => {
	t.after(mockActiveProject());
	const url = 'https://example.com/path';
	const existing = { _id: id, url, normalized_url: url, project: id, title: 'Saved', is_indexed: false, text_content: 'x'.repeat(250000) };
	t.mock.method(Url, 'findOne', (filter) => {
		assert.deepEqual(filter.in_trash, { $ne: true });
		if (filter.$or) return existing;
		return { select(fields) {
			assert.deepEqual(fields.text_content.$substrCP, [{ $ifNull: ['$text_content', ''] }, 1, 1]);
			return { lean: async () => ({ _id: id, total_chars: 3, text_content: '😀' }) };
		} };
	});
	const saved = await request('post', '/urls', { body: { project: id, url, title: 'Ignored' } });
	assert.equal(saved.body.duplicate, true);
	assert.equal(saved.body.url.title, 'Saved');
	assert.equal(saved.body.url.is_indexed, false);
	assert.ok(JSON.stringify(saved.body).length < 500);
	const result = await request('get', '/urls/:id', { query: { mcp: 'true', offset: '1', limit: '1' } });
	assert.deepEqual(result.body.url, { _id: id, text_content: '😀', offset: 1, total_chars: 3, has_more: true, next_offset: 2 });
});

test('MCP read limits reject invalid values before contacting storage', async () => {
	for (const [path, args] of [['/urls/:id', { limit: '20001' }], ['/emails/:id/thread', { page: '0' }], ['/emails/:id/thread', { limit: '51' }], ['/graph', { node_limit: '101' }], ['/graph', { edge_limit: '-1' }]]) {
		assert.equal((await request('get', path, { query: { ...args, mcp: 'true' } })).statusCode, 400);
	}
});

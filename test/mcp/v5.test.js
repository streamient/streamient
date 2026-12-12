import assert from 'node:assert/strict';
import test from 'node:test';
import { createMcpToolCatalog } from '../../apps/mcp/tools/catalog.js';

const id = '507f1f77bcf86cd799439011';
const updatedAt = '2026-12-12T00:00:00.123Z';

test('MCP v5 keeps retry keys and delete guards on distinct paths and preserves compact warnings', async () => {
	let path;
	const item = { _id: id, updatedAt, duplicate: true, sync_warning: 'Pending', content: 'private' };
	const tools = createMcpToolCatalog({
		post: async (url, body) => {
			path = url;
			assert.equal(body.idempotency_key, 'retry-1');
			return { note: item, memory: item };
		},
		delete: async url => { path = url; return { sync_warning: 'Pending' }; },
		get: async url => { path = url; return { note: { ...item, text_content: '', total_chars: 0, content: undefined }, memory: item, url: item, projects: [{ ...item, metadata_truncated: true }] }; },
	});
	for (const [name, collection, create] of [['note', 'notes', 'create_note'], ['memory', 'memories', 'store_memory'], ['url', 'urls'], ['email', 'emails']]) {
		if (create) {
			const result = await tools[create].handler({ project_id: id, title: 'test', content: 'test', idempotency_key: 'retry-1' });
			assert.equal(path, '/' + collection + '/idempotent?mcp=compact');
			assert.deepEqual(result.structuredContent.data, { id, updated_at: updatedAt, duplicate: true, sync_warning: 'Pending' });
			assert.equal(tools[create].inputSchema.idempotency_key.safeParse('  ').success, false);
		}
		const deletion = await tools['delete_' + name].handler({ id, expected_updated_at: updatedAt });
		assert.equal(path, '/' + collection + '/' + id + '/guarded?expected_updated_at=' + encodeURIComponent(updatedAt));
		assert.equal(deletion.structuredContent.data.sync_warning, 'Pending');
	}
	assert.equal((await tools.read_note.handler({ id, limit: 50 })).structuredContent.data.text_content, '');
	assert.equal(path, '/notes/' + id + '?mcp=true&offset=0&limit=50');
	await tools.read_memory.handler({ id, offset: 5 });
	assert.equal(path, '/memories/' + id + '?mcp=true&offset=5&limit=4000');
	assert.equal((await tools.read_url.handler({ id })).structuredContent.data.updated_at, updatedAt);
	assert.equal((await tools.list_projects.handler()).structuredContent.data[0].metadata_truncated, true);
	for (const limit of [0, -1, 1.5, 101]) assert.equal(tools.suggest_memory_tags.inputSchema.limit.safeParse(limit).success, false);
});

test('typed and combined email search expose ISO dates only on v5', async () => {
	const result = { hits: [{ document: { id, created_at: 1, updated_at: 2 } }] };
	for (const retrievalVersion of [4, 5]) {
		const tools = createMcpToolCatalog({ post: async path => ({ results: path === '/emails/search' ? result : { emails: result } }) }, { retrievalVersion });
		for (const name of ['search_emails', 'search_knowledge']) {
			const data = (await tools[name].handler({ query: 'example' })).structuredContent.data;
			const [hit] = (data.emails ?? data).hits;
			assert.equal(hit.created_at, retrievalVersion === 5 ? new Date(1000).toISOString() : undefined);
			assert.equal(hit.updated_at, retrievalVersion === 5 ? new Date(2000).toISOString() : undefined);
		}
	}
});

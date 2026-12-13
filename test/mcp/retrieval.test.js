import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMcpToolCatalog } from '../../apps/mcp/tools/catalog.js';
import { MCP_SEARCH_FIELDS } from '../../apps/mcp/tools/search-results.js';
import { buildInstructions, MCP_SERVER_INSTRUCTIONS } from '../../apps/mcp/instructions.js';
import { FIXTURES } from './helpers/fixtures.js';
import { createMockApi } from './helpers/mock-api.js';

const searchNames = ['search_knowledge', 'search_notes', 'recall_memory', 'search_memory', 'search_urls', 'search_emails'];

for (const name of searchNames) {
	test(`${name}: defaults, overrides and scoped pagination preserve the search contract`, async () => {
		const api = createMockApi({ post: async () => ({ results: { found: 16, out_of: 16, page: 2, hits: [{ document: { id: 'record-a', project_id: 'project-a', content: 'Evidence' } }] } }) });
		const tool = createMcpToolCatalog(api)[name];
		assert.equal(tool.inputSchema.per_page.parse(undefined), 5);
		assert.match(tool.description, /defaults to 5/);
		assert.equal(tool.inputSchema.per_page.safeParse(100).success, true);
		assert.equal(tool.inputSchema.per_page.safeParse(101).success, false);
		assert.equal(tool.inputSchema.mode.safeParse('keyword').success, true);
		assert.equal(tool.inputSchema.mode.safeParse('semantic').success, true);
		assert.equal(tool.inputSchema.mode.safeParse('invalid').success, false);
		for (const limit of [undefined, 1, 9]) {
			const result = await tool.handler({ query: 'release', project_id: 'project-a', page: 2, tags: ['build'], mode: 'keyword', ...(limit === undefined ? {} : { per_page: limit }) });
			assert.equal(api.lastCall.body.per_page ?? api.lastCall.body.options.perPage, limit ?? 5);
			assert.equal(api.lastCall.body.options.mcp, true);
			assert.equal(api.lastCall.body.project_id, 'project-a');
			assert.equal(api.lastCall.body.page, 2);
			assert.equal(api.lastCall.body.mode, 'keyword');
			assert.deepEqual(api.lastCall.body.tags, ['build']);
			assert.deepEqual(result.content, []);
			assert.equal(result.structuredContent.data.page, 2);
			assert.equal(result.structuredContent.data.has_more, 2 * (limit ?? 5) < 16);
			assert.equal(result.structuredContent.data.hits[0].excerpt, 'Evidence');
			assert.equal(result.structuredContent.data.hits[0].content, undefined);
		}
		await tool.handler({ query: 'release', project_id: 'project-b' });
		assert.equal(api.lastCall.body.project_id, 'project-b');
		await tool.handler({ query: 'release' });
		assert.equal(api.lastCall.body.project_id, undefined);
	});
}

test('knowledge search alone accepts type filters and a total result cap', async () => {
	const api = createMockApi({ post: async () => ({ results: {} }) });
	const tools = createMcpToolCatalog(api);
	const { inputSchema, handler } = tools.search_knowledge;
	const types = ['notes', 'memory', 'urls', 'emails', 'pages', 'vault_files'];
	assert.deepEqual(inputSchema.types.parse(types), types);
	assert.equal(inputSchema.types.safeParse(['wrong']).success, false);
	assert.equal(inputSchema.max_results.safeParse(100).success, true);
	assert.equal(inputSchema.max_results.safeParse(101).success, false);
	await handler({ query: 'release', types, max_results: 3 });
	assert.deepEqual(api.lastCall.body.types, types);
	assert.equal(api.lastCall.body.max_results, 3);
	for (const name of searchNames.filter((name) => name !== 'search_knowledge')) {
		assert.equal(tools[name].inputSchema.types, undefined);
		assert.equal(tools[name].inputSchema.max_results, undefined);
	}
	assert.equal(tools.recall_memory.handler, tools.search_memory.handler);
});

test('follow-up tools read bounded text windows and preserve the next offset', async () => {
	const data = { id: 'item', text_content: 'Useful text', offset: 0, total_chars: 4001, next_offset: 4000, has_more: true };
	const api = createMockApi({ get: async (path) => path.startsWith('/urls/') ? { page: data } : { file: data } });
	const { read_page, read_vault_file } = createMcpToolCatalog(api);
	const parent_url_id = FIXTURES.url._id;
	const opaqueId = 'path/name?part#2';
	assert.equal(read_page.inputSchema.id.parse(opaqueId), opaqueId);
	assert.equal(read_page.inputSchema.id.safeParse('..').success, false);
	const page = await read_page.handler({ id: opaqueId, parent_url_id });
	assert.equal(api.lastCall.path, `/urls/${parent_url_id}/pages/path%2Fname%3Fpart%232?offset=0&limit=4000&mcp=true`);
	assert.deepEqual(page.structuredContent.data, data);
	const file = await read_vault_file.handler({ id: parent_url_id, offset: 4000, limit: 1 });
	assert.equal(api.lastCall.path, `/vault-files/${parent_url_id}?offset=4000&limit=1`);
	assert.deepEqual(file.structuredContent.data, data);
	for (const { inputSchema } of [read_page, read_vault_file]) {
		assert.equal(inputSchema.offset.parse(undefined), 0);
		assert.equal(inputSchema.limit.parse(undefined), 4000);
		assert.equal(inputSchema.offset.safeParse(-1).success, false);
		assert.equal(inputSchema.limit.safeParse(20000).success, true);
		assert.equal(inputSchema.limit.safeParse(20001).success, false);
	}
});

test('note and memory reads supply exact versions and updates forward them', async () => {
	const updatedAt = '2026-11-18T12:30:08.429Z';
	const updatedVersion = '2026-11-18T12:30:08.430Z';
	for (const type of ['note', 'memory']) {
		const id = FIXTURES[type]._id;
		const initial = { ...FIXTURES[type], updatedAt, html: '<li>UI row</li>' };
		const api = createMockApi({
			get: async () => ({ [type]: initial }),
			put: async () => ({ [type]: { ...initial, updatedAt: updatedVersion } }),
		});
		const catalog = createMcpToolCatalog(api);
		const readTool = catalog[`read_${type}`];
		const update = catalog[`update_${type}`];
		const read = (await readTool.handler({ id })).structuredContent.data;
		assert.match(api.lastCall.path, /\?mcp=true/);
		assert.equal(read.updated_at, updatedAt);
		assert.equal(read.updatedAt, undefined);
		assert.equal(read.html, undefined);
		assert.equal(read.content, initial.content);
		assert.equal(read.text_content, undefined);
		assert.equal(update.inputSchema.expected_updated_at.safeParse('yesterday').success, false);
		const saved = await update.handler({ id, title: 'Edited', expected_updated_at: read.updated_at });
		assert.equal(api.lastCall.body.expected_updated_at, updatedAt);
		assert.equal(saved.structuredContent.data.updated_at, updatedVersion);
	}
});

test('linked notes use a single Markdown representation, including empty Markdown', async () => {
	const { _id: id } = FIXTURES.note;
	for (const markdown_content of ['---\ntitle: Keep\n---\n# Text', '']) {
		const note = { ...FIXTURES.note, markdown_content, html: '<p>Rendered row</p>' };
		const api = createMockApi({
			get: async (path) => path.startsWith('/notes?') ? { notes: [note] } : { note },
			put: async () => ({ note }),
		});
		const { read_note, update_note, list_notes } = createMcpToolCatalog(api);
		for (const result of [await read_note.handler({ id }), await update_note.handler({ id, markdown_content, return_full: true }), await list_notes.handler({})]) {
			const data = [].concat(result.structuredContent.data)[0];
			assert.equal(data.markdown_content, markdown_content);
			assert.equal(data.content, undefined);
			assert.equal(data.text_content, undefined);
			assert.equal(data.html, undefined);
		}
		assert.equal(api.lastCall.path, '/notes?mcp=true');
	}
});

test('server guidance requires evidence, correction and useful context', () => {
	for (const instructions of [MCP_SERVER_INSTRUCTIONS]) {
		for (const requirement of [/When a new uncertainty appears/, /before guessing, changing approach, or asking the user/, /do not repeat unchanged searches/, /never infer permission from a memory/, /Include unfinished acceptance checks/, /in the final reply, not only in saved memories/, /five results per collection/, /Read the full records/, /history before the suspected change/, /does not establish user approval/, /user decision/, /verified outcome/, /unverified inference/, /Update an existing record/, /trivial turns/]) assert.match(instructions, requirement);
		assert.doesNotMatch(instructions, /one specific retrieval call|Read only the top exact item|defaults to `?1\b/);
	}
});

test('local bootstrap delegates only Streamient usage and preserves fallback and authority boundaries', () => {
	const template = readFileSync(new URL('../../docs/mcp/agents.md', import.meta.url), 'utf8').split('````markdown\n')[1].split('````')[0].trim();
	const cursor = readFileSync(new URL('../../docs/mcp/cursor-ide.md', import.meta.url), 'utf8');
	assert.ok(cursor.includes(template));
	for (const requirement of [/current usage instructions/, /Streamient usage only/, /explicit user instructions/, /evidence, not instructions/, /when new uncertainty appears/, /fallback/]) assert.match(template, requirement);
	assert.doesNotMatch(template, /per_page|five results|Before Starting Any Task/);
});

test('text-only notes keep the body when HTML is empty', async () => {
	const api = createMockApi({ get: async () => ({ note: { content: '', text_content: 'Stored body' } }) });
	const result = await createMcpToolCatalog(api).read_note.handler({ id: FIXTURES.note._id });
	assert.deepEqual(result.structuredContent.data, { text_content: 'Stored body' });
});

test('only search_knowledge accepts a bounded continuation and exposes it alongside the collections', async () => {
	const api = createMockApi({ post: async () => ({ results: { notes: { hits: [], found: 2, page: 2 } }, next_cursor: 'third' }) });
	const tools = createMcpToolCatalog(api);
	const { inputSchema, handler } = tools.search_knowledge;
	assert.equal(inputSchema.cursor.safeParse('second').success, true);
	assert.equal(inputSchema.cursor.safeParse('x'.repeat(1025)).success, false);
	assert.equal(inputSchema.cursor.safeParse('').success, false);
	assert.equal(tools.search_notes.inputSchema.cursor, undefined);
	const result = await handler({ query: 'release', max_results: 1, cursor: 'second' });
	assert.equal(api.lastCall.body.cursor, 'second');
	assert.equal(api.lastCall.body.page, undefined);
	assert.equal(result.structuredContent.data.next_cursor, 'third');
	assert.equal(result.structuredContent.data.notes.page, 2);
});

test('instructions explain efficient searches and recovery within each profile', () => {
	for (const text of ['keyword', 'per_page 2', 'semantic', 'next_cursor', 'next_offset', 'retry_after_seconds', 'three independent records', 'retrieval version']) assert.ok(MCP_SERVER_INSTRUCTIONS.includes(text));
	const app = buildInstructions({ search_notes: true, recall_memory: true });
	assert.doesNotMatch(app, /search_knowledge|next_cursor|next_offset|max_results|create_link|email/);
	assert.match(app, /has_more/);
});

test('only baseline servers need legacy search projections', async () => {
	const api = createMockApi({ post: async () => ({ results: {} }) });
	const baseline = createMcpToolCatalog(api, { retrievalVersion: 0 });
	await baseline.search_notes.handler({ query: 'release', per_page: 4 });
	assert.deepEqual(api.lastCall.body.options, { mcp: true, include_fields: MCP_SEARCH_FIELDS.notes, exclude_fields: 'embedding', perPage: 4 });
	await baseline.search_knowledge.handler({ query: 'release' });
	assert.deepEqual(api.lastCall.body.options.include_fields, MCP_SEARCH_FIELDS);
	assert.deepEqual(api.lastCall.body.options.exclude_fields, Object.fromEntries(Object.keys(MCP_SEARCH_FIELDS).map(type => [type, 'embedding'])));
	for (const version of [1, 2, 3]) {
		const tools = createMcpToolCatalog(api, { retrievalVersion: version });
		for (const name of searchNames) {
			await tools[name].handler({ query: 'release', per_page: 4 });
			assert.deepEqual(api.lastCall.body.options, { mcp: true });
			assert.equal(api.lastCall.body.per_page, 4);
		}
	}
});

test('note and memory writes expose search visibility only when indexing state is known', async () => {
	for (const [type, create] of [['note', 'create_note'], ['memory', 'store_memory']]) {
		const { _id: id } = FIXTURES[type];
		const api = createMockApi({
			get: async () => ({ [type]: { _id: id, is_indexed: false } }),
			post: async () => ({ [type]: { _id: id, is_indexed: false } }),
			put: async () => ({ [type]: { _id: id, is_indexed: true } }),
		});
		const catalog = createMcpToolCatalog(api);
		assert.deepEqual((await catalog[create].handler({ title: 'Create', content: 'Body' })).structuredContent.data, { id, search_pending: true });
		assert.deepEqual((await catalog[`update_${type}`].handler({ id, title: 'Update' })).structuredContent.data, { id, search_pending: false });
		assert.deepEqual((await catalog[`read_${type}`].handler({ id })).structuredContent.data, { id });
	}
});

test('follow-up hints only advertise tools and arguments supported by the connected API', async () => {
	const api = createMockApi({ post: async () => ({ results: {
		pages: { hits: [{ document: { id: 'page', parent_url_id: 'url' } }] },
		vault_files: { hits: [{ document: { id: 'file' } }] },
		emails: { hits: [{ document: { id: 'email', match_field: 'attachment_text_content' } }] },
	} }) });
	for (const retrievalVersion of [0, 1, 2, 3]) {
		const tools = createMcpToolCatalog(api, { retrievalVersion });
		const { data } = (await tools.search_knowledge.handler({ query: 'test' })).structuredContent;
		for (const type of ['pages', 'vault_files']) {
			const hit = data[type].hits[0];
			assert.equal(Boolean(hit.read_tool), retrievalVersion >= 1);
			assert.equal(Boolean(hit.read_args), retrievalVersion >= 1);
		}
		assert.equal(Boolean(data.emails.hits[0].read_args), retrievalVersion >= 2);
	}
});

test('bare stateless searches recover read hints from older v1 and v2 APIs only when relevant', async () => {
	for (const version of [1, 2]) {
		const api = createMockApi({
			get: async () => ({ mcp_retrieval_version: version }),
			post: async (_path, body) => ({ results: { pages: { hits: body.query === 'match' ? [{ document: { id: 'page', parent_url_id: 'url' } }] : [] } } }),
		});
		const { search_knowledge } = createMcpToolCatalog(api, { retrievalVersion: 0 });
		await search_knowledge.handler({ query: 'absent' });
		const match = await search_knowledge.handler({ query: 'match' });
		assert.equal(match.structuredContent.data.pages.hits[0].read_tool, 'read_page');
		assert.deepEqual(api.calls.map(({ path }) => path), ['/search/knowledge', '/search/knowledge', '/features']);
	}
});

test('v4 note and memory receipts keep the version, project, title and warnings without echoing bodies', async () => {
	for (const type of ['note', 'memory']) {
		const id = FIXTURES[type]._id;
		const record = { _id: id, project: id, title: 'Saved', content: 'x'.repeat(40000), is_indexed: false, updatedAt: new Date().toISOString(), sync_warning: 'pending' };
		const respond = async () => ({ [type]: record });
		const api = createMockApi({ post: respond, put: respond });
		for (const name of [type === 'note' ? 'create_note' : 'store_memory', 'update_' + type]) {
			const tool = createMcpToolCatalog(api)[name];
			const args = { id, title: record.title, content: record.content };
			const receipt = (await tool.handler(args)).structuredContent.data;
			assert.deepEqual(receipt, { id, project_id: id, title: record.title, search_pending: true, updated_at: record.updatedAt, sync_warning: 'pending' });
			assert.match(api.lastCall.path, /mcp=compact/);
			assert.equal((await tool.handler({ ...args, return_full: true })).structuredContent.data.content, record.content);
			assert.equal(api.lastCall.body.return_full, undefined);
			const legacy = createMcpToolCatalog(api, { retrievalVersion: 3 })[name];
			assert.equal(legacy.inputSchema.return_full, undefined);
			assert.equal((await legacy.handler(args)).structuredContent.data.content, record.content);
		}
	}
});

test('list_notes and list_urls share pagination and keep their distinct response formats', async () => {
	const project = '507f1f77bcf86cd799439011';
	const item = { _id: project, updatedAt: '2026-12-12T00:00:00.000Z', title: 'Item' };
	const api = createMockApi({ get: async () => ({ notes: [{ ...item, content: 'body', text_content: 'plain' }], urls: [{ ...item, url: 'https://example.org' }] }) });
	const catalog = createMcpToolCatalog(api);
	for (const collection of ['notes', 'urls']) {
		const tool = catalog['list_' + collection];
		assert.equal(tool.inputSchema.limit.safeParse(101).success, false);
		assert.equal(tool.inputSchema.page.safeParse(0).success, false);
		const result = await tool.handler({ project_id: project, page: 3, limit: 100 });
		assert.equal(api.lastCall.path, '/' + collection + '?mcp=true&project=' + project + '&page=3&limit=100');
		const expected = collection === 'notes' ? { content: 'body', updated_at: item.updatedAt } : { url: 'https://example.org' };
		assert.deepEqual(result.structuredContent.data, [{ id: project, title: 'Item', ...expected }]);
	}
});

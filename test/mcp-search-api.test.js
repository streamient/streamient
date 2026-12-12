import assert from 'node:assert/strict';
import { test } from 'node:test';
import router from '../routes/api.js';
import { accountWork, Tenant } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient, searchMcp } from '../modules/typesense.js';
import { SearchResults } from '../modules/search_results.js';

const types = ['notes', 'memory', 'urls', 'emails', 'pages', 'vault_files'];
const project = '507f1f77bcf86cd799439011';

function fixture(t, host, counts = [2, 3, 4, 5, 6, 7]) {
	const ts = getTypesenseClient();
	const calls = [];
	const names = types.map((key) => buildCollectionName(key, host));
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const setup = t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => name ? { fields: [] } : names.map((name) => ({ name })),
		update: async () => {},
	}));
	const perform = t.mock.method(ts.multiSearch, 'perform', async ({ searches }) => {
		calls.push(searches);
		return { results: searches.map(({ collection, offset, limit, page, per_page }) => {
			const index = names.indexOf(collection);
			assert.ok(index >= 0);
			const found = counts[index];
			const start = offset ?? ((page - 1) * per_page);
			const size = limit ?? per_page;
			const grouped_hits = Array.from({ length: Math.min(found - start, size) }, (_, i) => {
				const id = types[index] + (start + i);
				const body = 'intro '.repeat(200) + 'specific evidence';
				const document = { id: id + '_chunk_2', source_id: id, project_id: project, updated_at: 23, text_content: body };
				if (types[index] === 'pages') {
					delete document.updated_at;
					Object.assign(document, { parent_url_id: 'url', crawled_at: 34 });
				}
				return { hits: [{ document }] };
			});
			return { found, out_of: 99, grouped_hits };
		}) };
	});
	async function request(path, body, context) {
		const handler = router.stack.find((layer) => layer.route?.path === path).route.stack.at(-1).handle;
		const res = { status(code) { this.statusCode = code; return this; }, json(data) { return data; } };
		return handler({ host_id: host, body: { options: { mcp: true }, ...body }, ...context }, res);
	}
	return { calls, names, setup, perform, request };
}

test('MCP API keeps filtered and unfiltered pages semantic and grouped without web tickets or hydration', async (t) => {
	const { request, calls, names } = fixture(t, 'semantic');
	t.mock.method(SearchResults.prototype, 'list', () => assert.fail('web path'));
	const body = { query: 'specific', project_id: project, per_page: 1 };
	const { results } = await request('/search/knowledge', body);
	assert.deepEqual(Object.keys(results), types);
	assert.equal(results.notes.hits[0].document.id, 'notes0');
	assert.equal(results.pages.hits[0].document.parent_url_id, 'url');
	assert.equal(results.pages.hits[0].document.updated_at, 34);
	for (const [i, path] of ['/notes/search', '/memories/search', '/urls/search', '/emails/search'].entries()) {
		const { results } = await request(path, { ...body, page: 2, ...(i !== 3 ? { tags: ['build', 'api'] } : {}) });
		const [search] = calls.at(-1);
		assert.equal(calls.at(-1).length, 1);
		assert.equal(search.collection, names[i]);
		assert.equal(search.query_by, 'embedding');
		assert.equal(search.vector_query, calls[0][i].vector_query);
		assert.equal(search.group_by, 'source_id');
		assert.equal(search.page, 2);
		assert.equal(search.per_page, 1);
		assert.ok(search.filter_by.includes('project_id:=`' + project + '`'));
		assert.ok(search.filter_by.includes('in_trash:=false'));
		if (i !== 3) assert.ok(search.filter_by.includes('tags:=`api` && tags:=`build`'));
		assert.equal(results.has_more, i !== 0);
		assert.equal(results.page, 2);
		const doc = results.hits[0].document;
		assert.equal(doc.id, types[i] + '1');
		assert.equal(doc.updated_at, 23);
		assert.match(doc.excerpt, /specific evidence/);
		assert.ok(doc.excerpt.length <= 400);
		for (const key of ['text_content', 'ticket', 'actions']) assert.equal(doc[key], undefined);
	}
});

test('tag-only returns indexed evidence, keyword mode uses highlights, type and email restrictions apply before search', async (t) => {
	const { request, calls, names, perform } = fixture(t, 'filters');
	const result = await request('/search/knowledge', { query: '', tags: ['in_trash:foo'] });
	assert.deepEqual(Object.keys(result.results), ['notes', 'memory', 'urls']);
	assert.match(result.results.memory.hits[0].document.excerpt, /intro/);
	assert.ok(calls[0].every((s) => s.q === '*' && s.per_page === 5 && s.filter_by.startsWith('in_trash:=false') && !s.vector_query));
	const bridge = { authMethod: 'mcp-bridge', oauthScopes: 'mcp:read' };
	await request('/search/knowledge', { query: 'specific', mode: 'keyword', types: ['pages', 'emails'] }, bridge);
	assert.deepEqual(calls.at(-1).map((s) => s.collection), [names[4]]);
	assert.equal(calls.at(-1)[0].query_by, 'title,url,text_content');
	assert.equal((await request('/emails/search', { query: 'specific' }, bridge)).code, 'insufficient_scope');
	t.mock.method(Tenant, 'findOne', () => ({ select: () => ({ lean: async () => ({ plan: 'free' }) }) }));
	const authorized = { ...bridge, oauthScopes: 'mcp:read mcp:email' };
	assert.deepEqual((await request('/search/knowledge', { types: ['emails'] }, { ...authorized, isHosted: true })).results, {});
	assert.equal((await request('/notes/search', { types: ['emails'] })).results.found, 0);
	assert.equal(calls.length, 2);
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, grouped_hits: [{ hits: [{ document: { id: 'mail', text_content: 'unrelated' }, highlight: { attachment_text_content: { snippet: 'a <mark>keyword</mark> hit' } } }] }] }] }));
	const { results } = await request('/emails/search', { query: 'keyword', mode: 'keyword' }, authorized);
	assert.equal(results.hits[0].document.excerpt, 'a keyword hit');
});

test('global budgets rotate across six uneven collections without dropping, repeating or starving sources', async (t) => {
	const counts = [3, 16, 2, 1, 11, 4];
	const { request } = fixture(t, 'budget', counts);
	for (const [max_results, per_page] of [[2, 5], [1, 1], [4, 1], [5, 3], [7, 5], [12, 2]]) {
		const seen = [];
		for (let page = 1; page <= 40; page++) {
			const { results } = await request('/search/knowledge', { query: 'specific', max_results, per_page, page });
			const ids = Object.values(results).flatMap(({ hits }) => hits.map(({ document }) => document.id));
			assert.ok(ids.length > 0 && ids.length <= max_results);
			assert.ok(Object.values(results).every(({ hits }) => hits.length <= per_page));
			seen.push(...ids);
			if (!Object.values(results).some((result) => result.has_more)) break;
		}
		if (max_results === 2) assert.deepEqual(seen.slice(0, 6), types.map((key) => key + '0'));
		assert.deepEqual(seen.sort(), types.flatMap((key, i) => Array.from({ length: counts[i] }, (_, j) => key + j)).sort());
	}
});

test('MCP rejects invalid limits and malformed or failed multi-search responses', async (t) => {
	const { perform } = fixture(t, 'strict');
	const search = (input) => searchMcp('strict', { query: 'text', types: ['notes'], ...input });
	for (const params of [{ page: -1 }, { per_page: 101 }, { max_results: 101 }, { mode: 'other' }, { project_id: 'invalid' }, { types: ['unknown'] }]) await assert.rejects(search(params), { status: 400 });
	assert.equal(perform.mock.callCount(), 0);
	for (const results of [[], [{ error: 'bad filter', code: 400 }], [{ found: 2 }], [{ found: 1, grouped_hits: [{ hits: [] }] }], [{ found: 0, hits: [], search_cutoff: true }]]) {
		perform.mock.mockImplementationOnce(async () => ({ results }));
		await assert.rejects(search());
	}
	perform.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
	await assert.rejects(search(), /offline/);
});

test('legacy fallback preserves requested page, mode and filters, and retries only the affected type', async (t) => {
	const { perform, names } = fixture(t, 'legacy');
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 0, grouped_hits: [] }, { code: 400, error: 'source_id field missing' }] }));
	perform.mock.mockImplementationOnce(async ({ searches }) => {
		assert.equal(searches.length, 1);
		const [search] = searches;
		assert.equal(search.collection, names[1]);
		assert.equal(search.group_by, undefined);
		assert.equal(search.query_by, 'embedding');
		assert.equal(search.page, 2);
		assert.match(search.filter_by, /tags:=`api`/);
		return { results: [{ found: 6, hits: [{ document: { id: 'legacy', content: 'verified' } }] }] };
	}, 1);
	const results = await searchMcp('legacy', { query: 'verified', tags: ['api'], page: 2, types: ['notes', 'memory'] });
	assert.equal(results.memory.hits[0].document.excerpt, 'verified');
	assert.equal(results.memory.has_more, false);
});

test('warm MCP setup avoids schema probes until expiry and repairs a missing collection once', async (t) => {
	const { setup, perform } = fixture(t, 'warm');
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const search = () => searchMcp('warm', { types: ['notes'] });
	await Promise.all([search(), search()]);
	const initial = setup.mock.callCount();
	assert.equal(initial, types.length * 2);
	await search();
	assert.equal(setup.mock.callCount(), initial);
	now += 31_000;
	await search();
	assert.equal(setup.mock.callCount(), initial + 1);
	const missing = async () => ({ results: [{ code: 404, error: 'collection missing' }] });
	perform.mock.mockImplementationOnce(missing);
	await search();
	assert.equal(setup.mock.callCount(), initial * 2 + 1);
	perform.mock.mockImplementation(missing);
	await assert.rejects(search(), /collection missing/);
	assert.equal(setup.mock.callCount(), initial * 3 + 1);
});

test('inline type filters can narrow MCP types but cannot expand them', async (t) => {
	const { request, calls } = fixture(t, 'inline');
	for (const query of ['specific type:email', 'type:notes,url', 'TYPE:note type:memory']) {
		await assert.rejects(request('/search/knowledge', { query, types: ['notes'] }), { status: 400 });
	}
	await assert.rejects(searchMcp('inline', { query: 'type:email', types: ['notes'] }), { status: 400 });
	assert.equal(calls.length, 0);
	const { results } = await request('/search/knowledge', { query: 'specific type:note tag:"type:email"', types: ['notes', 'memory'] });
	assert.deepEqual(Object.keys(results), ['notes']);
	assert.equal(calls[0][0].q, 'specific');
	assert.match(calls[0][0].filter_by, /tags:=`type:email`/);
	assert.deepEqual(Object.keys((await request('/search/knowledge', { query: 'type:memory,url' })).results), ['memory', 'urls']);
});

test('two hits across six collections fetch two full groups then only two cursor windows', async (t) => {
	const host = 'abundant';
	const { calls, names } = fixture(t, host, types.map(() => 100));
	const input = { query: 'specific', project_id: project, max_results: 2 };
	const pagination = {};
	const results = await searchMcp(host, input, { pagination, userId: 'user' });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].map((s) => s.per_page), [1, 1, 0, 0, 0, 0]);
	assert.deepEqual(Object.values(results).map((r) => r.found), types.map(() => 100));
	const cursor = pagination.next_cursor;
	assert.ok(cursor && cursor.length <= 1024);
	const next = await searchMcp(host, { ...input, cursor }, { userId: 'user' });
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].map((s) => s.collection), names.slice(2, 4));
	assert.ok(calls[1].every((s) => s.offset === 0 && s.limit === 1 && s.filter_by.includes(project) && s.vector_query === calls[0][0].vector_query));
	assert.deepEqual(next, await searchMcp(host, { ...input, page: 2 }));
	assert.deepEqual(Object.values(next).flatMap((r) => r.hits.map((hit) => hit.document.id)), ['urls0', 'emails0']);
});

test('sparse first pages fetch only missing ranks and cursor pages end without duplicates', async (t) => {
	const host = 'sparse';
	const counts = [0, 5, 0, 1, 0, 0];
	const { calls, names } = fixture(t, host, counts);
	const input = { query: 'specific', max_results: 3, mode: 'keyword' };
	const pagination = {};
	const results = await searchMcp(host, input, { pagination });
	assert.deepEqual(calls[0].map((s) => s.per_page), [1, 1, 1, 0, 0, 0]);
	assert.deepEqual(calls[1].map((s) => [s.collection, s.offset, s.limit]), [[names[1], 1, 1], [names[3], 0, 1]]);
	assert.deepEqual(results.memory.hits.map((h) => h.document.id), ['memory0', 'memory1']);
	assert.equal(results.emails.hits[0].document.id, 'emails0');
	const last = {};
	const next = await searchMcp(host, { ...input, cursor: pagination.next_cursor }, { pagination: last });
	assert.deepEqual(next.memory.hits.map((h) => h.document.id), ['memory2', 'memory3', 'memory4']);
	assert.equal(last.next_cursor, undefined);
	assert.ok(Object.values(next).every((r) => !r.has_more));
});

test('cursor is bound to the tenant, user, eligible collections, search parameters and expiry', async (t) => {
	const host = 'binding';
	const { calls } = fixture(t, host);
	const input = { query: 'specific', max_results: 2, project_id: project };
	const pagination = {};
	const userId = 'first';
	await searchMcp(host, input, { userId, pagination });
	const cursor = pagination.next_cursor;
	const next = (params = {}, options = {}, tenant = host) => searchMcp(tenant, { ...input, cursor, ...params }, { userId, ...options });
	for (const params of [{ page: 2 }, { project_id: '' }, { types }, { tags: ['api'] }, { mode: 'keyword' }, { per_page: 1 }, { max_results: 3 }, { query: 'other' }, { cursor: 'x'.repeat(1025) }, { cursor: '' }, { cursor: null }, { cursor: cursor.slice(0, -1) + (cursor.endsWith('a') ? 'b' : 'a') }]) {
		await assert.rejects(next(params), { status: 400 });
	}
	await assert.rejects(next({}, {}, 'other'), { status: 400 });
	await assert.rejects(next({}, { userId: 'second' }), { status: 400 });
	await assert.rejects(next({}, { includeEmails: false }), { status: 400 });
	const now = Date.now();
	t.mock.method(Date, 'now', () => now + 300_001);
	await assert.rejects(next(), { status: 400 });
	assert.equal(calls.length, 1);
});

test('URL descriptions and metadata stay bounded while preserving evidence near the query', async (t) => {
	const { perform } = fixture(t, 'description');
	const document = { id: 'url', title: 'A'.repeat(2000), description: 'B'.repeat(4000) + ' find Map<K, V> here', tags: Array(50).fill('API') };
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document }] }] }));
	const { urls } = await searchMcp('description', { query: 'find', types: ['urls'] });
	const hit = urls.hits[0].document;
	assert.ok(hit.title.length <= 400 && hit.description.length <= 400 && hit.tags.length <= 20);
	assert.match(hit.excerpt, /find Map<K, V> here/);
});

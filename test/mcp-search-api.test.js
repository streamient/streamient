import { noHealth } from './helpers/no-health.js';
import { EventEmitter } from 'node:events';
import { Decision } from '../model/decision.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import router from '../routes/api.js';
import { getCache } from '../modules/cache.js';
import { accountWork, Tenant } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient, importDocuments, removeDocumentsByIds, searchMcp, toIndexDocs } from '../modules/typesense.js';
import { SearchResults } from '../modules/search_results.js';
import { slimSearchResults } from '../apps/mcp/tools/search-results.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';

const types = ['notes', 'memory', 'urls', 'emails', 'pages', 'vault_files'];
const project = '507f1f77bcf86cd799439011';

function fixture(t, host, counts = [2, 3, 4, 5, 6, 7]) {
	t.mock.method(Decision, 'aggregate', async () => []);
	const ts = getTypesenseClient();
	let revision;
	const get = t.mock.method(Tenant, 'findOne', () => ({ select: () => ({ lean: async () => ({ index_revision: revision }) }) }));
	t.mock.method(Tenant, 'updateOne', async ({ host_id }, { $set }) => {
		assert.equal(host_id, host);
		revision = $set.index_revision;
	});
	const calls = [];
	const names = types.map((key) => buildCollectionName(key, host));
	noHealth(t);
	t.mock.method(accountWork, 'acquire', async () => async ({ indexChanged } = {}) => {
		if (indexChanged) revision = 'published';
	});
	const setup = t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => name ? { fields: [] } : names.map((name) => ({ name })),
		update: async () => {},
		documents: () => ({ import: async (docs) => docs.map(() => ({ success: true })), delete: async () => ({ num_deleted: 1 }) }),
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
				const document = { id: id + '_chunk_2', source_id: id, project_id: project, created_at: 11, updated_at: 23, text_content: body };
				if (types[index] === 'pages') {
					delete document.updated_at;
					Object.assign(document, { parent_url_id: 'url', crawled_at: 34 });
				}
				return { hits: [{ document }] };
			});
			return { found, out_of: 99, grouped_hits };
		}) };
	});
	async function request(path, body, context, events = new EventEmitter()) {
		const handler = router.stack.find((layer) => layer.route?.path === path).route.stack.at(-1).handle;
		const res = Object.assign(events, { status(code) { this.statusCode = code; return this; }, json(data) { return data; } });
		return handler({ host_id: host, body: { options: { mcp: true }, ...body }, ...context }, res);
	}
	return { calls, names, setup, perform, request, get };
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
		if (i === 3) {
			assert.match(search.include_fields, /created_at,updated_at/);
			assert.equal(doc.created_at, 11);
		}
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
	assert.ok((await request('/search/knowledge', { types: ['emails'] }, { ...authorized, isHosted: true })).results.emails.found > 0);
	await assert.rejects(request('/notes/search', { types: ['emails'] }), { status: 400 });
	assert.equal(calls.length, 3);
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, grouped_hits: [{ hits: [{ document: { id: 'mail', text_content: 'unrelated' }, highlight: { attachment_text_content: { snippet: 'a <mark>keyword</mark> hit' } } }] }] }] }));
	const { results } = await request('/emails/search', { query: 'keyword', mode: 'keyword' }, authorized);
	assert.equal(results.hits[0].document.excerpt, 'a keyword hit');
	assert.equal(results.hits[0].document.match_field, 'attachment_text_content');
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

test('short numbered pages and changed refill counts require a fresh search', async (t) => {
	const host = 'partial-search';
	const { perform } = fixture(t, host);
	const hits = [{ document: { id: 'one' } }];
	const changed = { status: 409, code: 'search_changed' };
	const input = { query: 'release', per_page: 3, types: ['notes'] };
	for (const found of [5, 10]) {
		perform.mock.mockImplementationOnce(async () => ({ results: [{ found, hits }] }));
		await assert.rejects(searchMcp(host, { ...input, page: 2 }), changed);
	}
	const broad = { ...input, mode: 'keyword', per_page: 5, types: ['notes', 'urls'] };
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 2, hits }, { found: 0, hits: [] }] }));
	await assert.rejects(searchMcp(host, { ...broad, max_results: 2 }), changed);
	for (const found of [4, 5]) {
		perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 4, hits: [...hits, { document: { id: 'two' } }] }, { found: 0, hits: [] }] }));
		perform.mock.mockImplementationOnce(async () => ({ results: [{ found, hits: [] }] }), perform.mock.callCount() + 1);
		await assert.rejects(searchMcp(host, { ...broad, max_results: 4 }), changed);
	}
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
	const { setup, perform, names } = fixture(t, 'warm');
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const search = () => searchMcp('warm', { types: ['notes'] });
	await Promise.all([search(), search()]);
	const initial = setup.mock.callCount();
	assert.equal(initial, 2);
	await search();
	assert.equal(setup.mock.callCount(), initial);
	now += 31_000;
	await search();
	assert.equal(setup.mock.callCount(), initial * 2);
	const missing = async () => ({ results: [{ code: 404, error: 'collection missing' }] });
	perform.mock.mockImplementationOnce(missing);
	await search();
	assert.equal(setup.mock.callCount(), initial * 3);
	perform.mock.mockImplementation(missing);
	await assert.rejects(search(), /collection missing/);
	assert.equal(setup.mock.callCount(), initial * 4);
	assert.ok(setup.mock.calls.every((call) => call.arguments[0] === names[0]));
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

test('small dense searches return only allocated candidates and resume at the next collection', async (t) => {
	const host = 'abundant';
	const { calls, names, setup } = fixture(t, host, types.map(() => 100));
	const input = { query: 'specific', project_id: project, max_results: 2 };
	const pagination = {};
	const results = await searchMcp(host, input, { pagination, userId: 'user' });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].map((s) => s.per_page), [2, 2, 2, 2, 2, 2]);
	assert.deepEqual(Object.values(results).map((r) => r.hits.length), [1, 1, 0, 0, 0, 0]);
	assert.deepEqual(Object.values(results).map((r) => r.found), types.map(() => 100));
	const cursor = pagination.next_cursor;
	assert.ok(cursor && cursor.length <= 1024);
	const now = Date.now();
	t.mock.method(Date, 'now', () => now + 31_000);
	setup.mock.resetCalls();
	const next = await searchMcp(host, { ...input, cursor }, { userId: 'user' });
	assert.deepEqual(setup.mock.calls.map((call) => call.arguments[0]), [names[2], names[3], names[2], names[3]]);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].map((s) => s.collection), names.slice(2, 4));
	assert.ok(calls[1].every((s) => s.offset === 0 && s.limit === 1 && s.filter_by.includes(project) && s.vector_query === calls[0][0].vector_query));
	assert.deepEqual(next, await searchMcp(host, { ...input, page: 2 }));
	assert.deepEqual(Object.values(next).flatMap((r) => r.hits.map((hit) => hit.document.id)), ['urls0', 'emails0']);
});

test('small sparse first pages use a single bounded request and cursor pages end without duplicates', async (t) => {
	const host = 'sparse';
	const counts = [0, 5, 0, 1, 0, 0];
	const { calls } = fixture(t, host, counts);
	const input = { query: 'specific', max_results: 3, mode: 'keyword' };
	const pagination = {};
	const results = await searchMcp(host, input, { pagination });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].map((s) => s.per_page), [3, 3, 3, 3, 3, 3]);
	assert.deepEqual(results.memory.hits.map((h) => h.document.id), ['memory0', 'memory1']);
	assert.equal(results.emails.hits[0].document.id, 'emails0');
	const last = {};
	const next = await searchMcp(host, { ...input, cursor: pagination.next_cursor }, { pagination: last });
	assert.deepEqual(next.memory.hits.map((h) => h.document.id), ['memory2', 'memory3', 'memory4']);
	assert.equal(last.next_cursor, undefined);
	assert.ok(Object.values(next).every((r) => !r.has_more));
});

test('broad semantic and wildcard searches keep the first rotation small', async (t) => {
	const host = 'dense-unfiltered';
	const { calls } = fixture(t, host, types.map(() => 100));
	for (const query of ['specific', '*']) {
		const results = await searchMcp(host, { query, max_results: 3 });
		assert.deepEqual(calls.at(-1).map((s) => s.per_page), [1, 1, 1, 0, 0, 0]);
		assert.equal(Object.values(results).flatMap(({ hits }) => hits).length, 3);
	}
	assert.equal(calls.length, 2);
});

test('larger caps keep the count and refill path without fetching a full budget per collection', async (t) => {
	const host = 'large-sparse';
	const { calls, names } = fixture(t, host, [0, 0, 0, 0, 0, 10]);
	const results = await searchMcp(host, { query: 'specific', max_results: 4 });
	assert.deepEqual(calls[0].map((s) => s.per_page), [1, 1, 1, 1, 0, 0]);
	assert.deepEqual(calls[1].map((s) => [s.collection, s.offset, s.limit]), [[names[5], 0, 4]]);
	assert.equal(results.vault_files.hits.length, 4);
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
	assert.equal(hit.metadata_truncated, true);
	assert.equal(slimSearchResults(urls, { type: 'urls' }).hits[0].metadata_truncated, true);
	assert.match(hit.excerpt, /find Map<K, V> here/);
});

test('search preserves complete URLs and omits oversized addresses before sending results to MCP', async (t) => {
	const { perform } = fixture(t, 'url-size');
	const url = 'https://example.org/'.padEnd(2048, 'a');
	const hits = [url, url + 'a'].map((address, i) => ({ document: { id: 'url' + i, url: address } }));
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 2, hits }] }));
	const { urls } = await searchMcp('url-size', { query: 'example', types: ['urls'] });
	assert.deepEqual(urls.hits.map((hit) => hit.document), [{ id: 'url0', url }, { id: 'url1', metadata_truncated: true }]);
});

test('only semantic notes expand a question about a rationale and unfinished work', async t => {
	const { calls } = fixture(t, 'combined');
	const query = 'Why did the schedule change and what is still pending?';
	const search = (query, mode) => searchMcp('combined', { query, mode, project_id: project, types: ['notes', 'memory'] });
	await search(query, 'semantic');
	assert.match(calls[0][0].q, /decision candidate open task/);
	assert.equal(calls[0][1].q, query);
	await search(query, 'keyword');
	assert.ok(calls[1].every(request => request.q === query));
	await search('Why did the schedule change?', 'semantic');
	assert.ok(calls[2].every(request => request.q === 'Why did the schedule change?'));
});

test('a restricted knowledge search sets up and queries only its selected collection', async (t) => {
	const { calls, setup, request, names } = fixture(t, 'restricted');
	const search = (type) => request('/search/knowledge', { query: 'specific', types: [type], max_results: 1 });
	await Promise.all([search('notes'), search('memory')]);
	await search('notes');
	assert.deepEqual(setup.mock.calls.map((call) => call.arguments[0]), [names[0], names[0], names[1], names[1]]);
	assert.equal(calls.length, 3);
	assert.deepEqual(calls.map((batch) => batch.map((search) => search.collection)), [[names[0]], [names[1]], [names[0]]]);
});

test('blank MCP inputs cannot become a wildcard search, valid tag-only and explicit wildcard queries still work', async (t) => {
	const { calls, request } = fixture(t, 'blank');
	for (const input of [{}, { query: '' }, { query: ' \t' }, { query: ' ', tags: [' '] }, { query: 'word', tags: ['ok', ''] }, { query: 'tag:"   "' }, { query: '*', types: [] }, { query: 'word', project_id: ' ' }]) {
		await assert.rejects(request('/search/knowledge', input), { status: 400 });
	}
	await assert.rejects(request('/notes/search', { query: '  ' }), { status: 400 });
	assert.equal(calls.length, 0);
	await request('/notes/search', { query: '', tags: [' release '] });
	assert.match(calls[0][0].filter_by, /tags:=.release./);
	await request('/notes/search', { query: '*' });
	assert.equal(calls[1][0].q, '*');
});

test('keyword code stays literal and inline filters cannot conflict with a typed endpoint', async (t) => {
	const { request, calls } = fixture(t, 'code');
	const query = 'interface Z { type: "a" }';
	await request('/notes/search', { query, mode: 'keyword' });
	assert.equal(calls[0][0].q, query);
	await request('/notes/search', { query: query + ' type:note', mode: 'keyword' });
	assert.equal(calls[1][0].q, query);
	const compact = 'interface Z { type:"a" }';
	await request('/notes/search', { query: compact, mode: 'keyword' });
	assert.equal(calls[2][0].q, compact);
	await assert.rejects(request('/notes/search', { query: 'code', types: ['notes', 'memory'] }), { status: 400 });
	for (const mode of ['semantic', 'keyword']) {
		await assert.rejects(request('/notes/search', { query: 'type:memory', mode }), { status: 400 });
		await assert.rejects(request('/notes/search', { query: 'code type:notes,memory', mode }), { status: 400 });
	}
	assert.equal(calls.length, 3);
});

test('keyword tag properties stay literal alongside structured and inline tags', async (t) => {
	const { request, calls } = fixture(t, 'keyword-tag');
	for (const query of ['interface Z { tag: string }', 'tag: "release"']) {
		await request('/notes/search', { query: query + ' tag:stable tag:"public api"', mode: 'keyword', tags: ['docs'] });
		const [search] = calls.at(-1);
		assert.equal(search.q, query);
		assert.match(search.filter_by, /tags:=`docs` && tags:=`public api` && tags:=`stable`/);
	}
	for (const query of ['tag:', 'tag:"unfinished']) await assert.rejects(request('/notes/search', { query, mode: 'keyword' }), { status: 400 });
	await assert.rejects(request('/notes/search', { query: 'tag: string' }), { status: 400 });
});

test('a signed cursor rejects a changed source boundary even when result counts stay equal', async (t) => {
	const host = 'reordered';
	const { names, perform } = fixture(t, host);
	const input = { query: 'specific', types: ['notes', 'memory'], max_results: 1 };
	const ids = [['A', 'B'], ['C']];
	perform.mock.mockImplementation(async ({ searches }) => ({ results: searches.map(({ collection, offset = 0, limit, per_page }) => {
		const group = ids[names.indexOf(collection)];
		return { found: group.length, hits: group.slice(offset, offset + (limit ?? per_page)).map((id) => ({ document: { id } })) };
	}) }));
	const pagination = {};
	const first = await searchMcp(host, input, { pagination });
	assert.equal(first.notes.hits[0].document.id, 'A');
	const second = await searchMcp(host, { ...input, cursor: pagination.next_cursor }, { pagination });
	assert.equal(second.memory.hits[0].document.id, 'C');
	const cursor = pagination.next_cursor;
	const third = await searchMcp(host, { ...input, cursor });
	assert.equal(third.notes.hits[0].document.id, 'B');
	ids[0].reverse();
	await assert.rejects(searchMcp(host, { ...input, cursor }), { status: 400, code: 'invalid_cursor' });
});

test('search returns code-point offsets for page and vault text and omits unreliable legacy offsets', async (t) => {
	const host = 'offsets';
	const { perform } = fixture(t, host);
	for (const type of ['pages', 'vault_files']) {
		const text_content = '😀'.repeat(3001) + '  \n🎉Needle';
		const document = toIndexDocs(type, { id: type, text_content })[1];
		const search = async (query) => {
			perform.mock.mockImplementationOnce(async ({ searches }) => {
				assert.match(searches[0].include_fields, /chunk_index,total_chars/);
				return { results: [{ found: 1, hits: [{ document }] }] };
			});
			const results = await searchMcp(host, { query, types: [type] });
			return results[type].hits[0].document;
		};
		const matched = await search('needle');
		assert.equal(matched.match_offset, 3005);
		assert.equal(Array.from(text_content).slice(matched.match_offset).join(''), 'Needle');
		assert.equal(matched.chunk_index, undefined);
		assert.equal(matched.total_chars, undefined);
		assert.equal((await search('semantic')).match_offset, 2800);
		delete document.total_chars;
		assert.equal((await search('needle')).match_offset, undefined);
	}
});

test('v4 URL and attachment hints reach the exact code point in deep chunks independently of email body length', async (t) => {
	const host = 'deep-match';
	const { perform } = fixture(t, host);
	const prefix = '😀'.repeat(12003) + ' İ 🎉';
	const source = prefix + 'Needle🚀' + '🌞'.repeat(570);
	const offset = Array.from(prefix).length;
	for (const type of ['urls', 'emails']) {
		const attachment = type === 'emails';
		const field = attachment ? 'attachment_text_content' : 'text_content';
		const chunks = toIndexDocs(type, { id: type, text_content: 'body'.repeat(2200), [field]: source });
		const document = chunks.find((chunk) => chunk[field].includes('Needle'));
		const search = async (query) => {
			perform.mock.mockImplementationOnce(async ({ searches }) => {
				assert.match(searches[0].include_fields, /chunk_index,total_chars/);
				if (attachment) assert.match(searches[0].include_fields, /attachment_offset/);
				return { results: [{ found: 1, hits: [{ document }] }] };
			});
			const data = await searchMcp(host, { query, types: [type] });
			assert.equal(data[type].hits[0].document.attachment_offset, undefined);
			return slimSearchResults(data)[type].hits[0];
		};
		const matched = await search('needle');
		assert.equal(matched.match_offset, offset);
		assert.equal(Array.from(source).slice(matched.match_offset, offset + 7).join(''), 'Needle🚀');
		assert.deepEqual(matched.read_args, attachment ? { id: type, attachment_only: true, include_attachment_text: true, attachment_offset: offset } : { id: type, offset });
		assert.match(matched.excerpt, /🎉Needle🚀/);
		assert.ok(matched.excerpt.isWellFormed());
		assert.equal((await search('semantic')).match_offset, 11200);
		if (attachment) {
			delete document.attachment_offset;
			assert.equal((await search('needle')).match_offset, undefined);
		}
		delete document.total_chars;
		const legacy = await search('needle');
		assert.equal(legacy.match_offset, undefined);
		assert.deepEqual(legacy.read_args, attachment ? { id: type, include_attachment_text: true, attachment_only: true } : { id: type });
	}
});

test('v5 note, memory, and email body hints seek to deep Unicode matches', async (t) => {
	const host = 'v5-deep-body-match';
	const { perform } = fixture(t, host);
	const prefix = '😀'.repeat(12451) + ' İ 🎉';
	const source = prefix + 'Needle🚀' + '🌞'.repeat(570);
	const offset = Array.from(prefix).length;
	for (const type of ['notes', 'memory', 'emails']) {
		const field = type === 'memory' ? 'content' : 'text_content';
		const document = toIndexDocs(type, { id: type, [field]: source, ...(type === 'emails' ? { attachment_text_content: 'Needle in attachment' } : {}) }).find((chunk) => chunk[field].includes('Needle'));
		assert.ok(document.chunk_index > 1);
		assert.ok(document[field].isWellFormed());
		const search = async (mode) => {
			perform.mock.mockImplementationOnce(async ({ searches }) => {
				assert.match(searches[0].include_fields, /chunk_index,total_chars/);
				const highlight = mode === 'keyword' ? { [field]: { snippet: '🎉<mark>Needle</mark>🚀' } } : undefined;
				return { results: [{ found: 1, hits: [{ document, highlight }] }] };
			});
			return searchMcp(host, { query: 'needle', mode, types: [type] });
		};
		for (const mode of ['keyword', 'semantic']) {
			const data = await search(mode);
			const [hit] = slimSearchResults(data)[type].hits;
			assert.equal(hit.match_offset, offset);
			assert.equal(Array.from(source).slice(hit.match_offset, offset + 7).join(''), 'Needle🚀');
			assert.deepEqual(hit.read_args, { id: type, offset });
			assert.match(hit.excerpt, /🎉Needle🚀/);
			assert.ok(hit.excerpt.isWellFormed());
			assert.equal(data[type].hits[0].document.total_chars, undefined);
			assert.equal(slimSearchResults(data, { retrievalVersion: 4 })[type].hits[0].read_args, undefined);
		}
		delete document.total_chars;
		const [legacy] = slimSearchResults(await search('semantic'))[type].hits;
		assert.equal(legacy.match_offset, undefined);
		assert.equal(legacy.read_args, undefined);
	}
});

test('a sanitized body chunk falls back to its original code-point start', async (t) => {
	const host = 'sanitized-body-match';
	const { perform } = fixture(t, host);
	const source = '😀'.repeat(3010) + '\u0000' + 'needle';
	const document = toIndexDocs('notes', { id: 'note', text_content: source })[1];
	assert.match(document.text_content, /needle/);
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document }] }] }));
	const data = await searchMcp(host, { query: 'needle', types: ['notes'] });
	assert.deepEqual(slimSearchResults(data).notes.hits[0].read_args, { id: 'note', offset: 2800 });
});

test('metadata-only matches do not point to unrelated chunks', async t => {
	const { perform } = fixture(t, 'metadata');
	for (const type of ['notes', 'memory', 'urls', 'emails']) {
		const document = { id: type, chunk_index: 2, total_chars: 4000, attachment_offset: 2800, ...(type === 'emails' ? { attachment_text_content: 'unrelated' } : type === 'memory' ? { content: 'unrelated' } : { text_content: 'unrelated' }) };
		const match = type === 'emails' ? { highlight: { subject: { snippet: 'needle' } } } : { highlights: [{ field: 'title', snippet: 'needle' }] };
		perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document, ...match }] }] }));
		const data = await searchMcp('metadata', { query: 'needle', types: [type] });
		const [hit] = slimSearchResults(data)[type].hits;
		assert.equal(hit.match_offset, undefined);
		assert.equal(hit.read_args?.attachment_only, undefined);
		assert.equal(hit.excerpt, 'needle');
	}
	const document = { id: 'note', excerpt: 'stale preview', text_content: 'unrelated' };
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document, highlight: { tags: [{ snippet: 'needle' }] } }] }] }));
	const { notes } = await searchMcp('metadata', { query: 'needle', types: ['notes'] });
	assert.equal(notes.hits[0].document.excerpt, undefined);
});

test('wildcard and filter-only listings do not fabricate passage or attachment matches', async (t) => {
	const { perform } = fixture(t, 'wildcards');
	for (const type of types) {
		const field = type === 'emails' ? 'attachment_text_content' : type === 'memory' ? 'content' : 'text_content';
		const document = toIndexDocs(type, { id: type, parent_url_id: 'parent', [field]: 'a'.repeat(4000) })[1];
		for (const params of [{ query: '*' }, {}, ...(type === 'urls' ? [{ tags: ['docs'] }] : [])]) {
			perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document }] }] }));
			const results = await searchMcp('wildcards', { ...params, types: [type] });
			const hit = slimSearchResults(results)[type].hits[0];
			assert.equal(hit.match_field, undefined);
			assert.equal(hit.match_offset, undefined);
			assert.equal(hit.read_args?.attachment_only, undefined);
			assert.equal(hit.read_args?.offset, undefined);
		}
	}
});

test('empty attachments use the body window for body matches', async (t) => {
	const { perform } = fixture(t, 'empty-attachment');
	const [document] = toIndexDocs('emails', { id: 'message', text_content: 'needle', attachment_text_content: '' });
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document }] }] }));
	const data = await searchMcp('empty-attachment', { query: 'needle', types: ['emails'] });
	const [hit] = slimSearchResults(data).emails.hits;
	assert.equal(hit.match_field, undefined);
	assert.equal(hit.match_offset, 0);
	assert.deepEqual(hit.read_args, { id: 'message', offset: 0 });
});

test('an attachment-only semantic chunk points to attachment text without exposing the raw field', async (t) => {
	const { perform, request } = fixture(t, 'attachment');
	const document = toIndexDocs('emails', { id: 'message', text_content: 'body', attachment_text_content: 'relevant PDF' })[1];
	perform.mock.mockImplementationOnce(async () => ({ results: [{ found: 1, hits: [{ document }] }] }));
	const { results } = await request('/emails/search', { query: 'evidence' });
	assert.equal(results.hits[0].document.match_field, 'attachment_text_content');
	assert.equal(results.hits[0].document.excerpt, 'relevant PDF');
	assert.equal(results.hits[0].document.attachment_text_content, undefined);
});

test('a cursor without a shared generation rechecks earlier pages even when its last window stays put', async (t) => {
	const host = 'same-boundary';
	const { names, perform } = fixture(t, host);
	const input = { query: '*', types: ['notes', 'urls'], max_results: 2 };
	const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
	perform.mock.mockImplementation(async ({ searches }) => ({ results: searches.map(({ collection, offset = 0, limit, per_page }) => {
		const group = collection === names[0] ? ids : [];
		return { found: group.length, hits: group.slice(offset, offset + (limit ?? per_page)).map((id) => ({ document: { id } })) };
	}) }));
	const pagination = {};
	const first = await searchMcp(host, input, { pagination });
	assert.deepEqual(first.notes.hits.map((hit) => hit.document.id), ['A', 'B']);
	const second = await searchMcp(host, { ...input, cursor: pagination.next_cursor }, { pagination });
	assert.deepEqual(second.notes.hits.map((hit) => hit.document.id), ['C', 'D']);
	[ids[0], ids[4]] = [ids[4], ids[0]];
	await assert.rejects(searchMcp(host, { ...input, cursor: pagination.next_cursor }), { status: 400, code: 'invalid_cursor' });
});

test('successful index changes expire signed cursors across workers and a revision-backed continuation overlaps only one hit', async (t) => {
	const host = 'generation';
	const { get, calls } = fixture(t, host, [200, 200]);
	const input = { query: '*', types: ['notes', 'memory'], max_results: 100, per_page: 100 };
	const pagination = {};
	await searchMcp(host, { ...input, types: ['notes'] }, { pagination });
	await searchMcp(host, { ...input, max_results: undefined }, { pagination });
	assert.equal(get.mock.callCount(), 0);
	await searchMcp(host, input, { pagination });
	const resume = () => searchMcp(host, { ...input, cursor: pagination.next_cursor });
	await importDocuments(host, 'notes', [{ id: 'moved' }]);
	await assert.rejects(resume(), { code: 'invalid_cursor' });
	await searchMcp(host, input, { pagination });
	await resume();
	assert.deepEqual(calls.at(-1).map(({ offset, limit }) => [offset, limit]), [[49, 51], [49, 51]]);
	// An old cache value, including one surviving an outage, has no authority.
	t.mock.method(getCache(), 'get', async () => 'published');
	t.mock.method(getCache(), 'set', async () => false);
	t.mock.method(getCache(), 'delete', async () => false);
	await removeDocumentsByIds(host, 'notes', ['moved']);
	await assert.rejects(resume(), { code: 'invalid_cursor' });
});

test('legacy cursor checks stay bounded and leave numbered paging available', async (t) => {
	const host = 'uncached';
	const { calls } = fixture(t, host, [500, 0]);
	const input = { query: '*', types: ['notes', 'memory'], max_results: 100, per_page: 100 };
	const first = {};
	await searchMcp(host, input, { pagination: first });
	const second = {};
	const results = await searchMcp(host, { ...input, cursor: first.next_cursor }, { pagination: second });
	assert.equal(second.next_cursor, undefined);
	assert.equal(results.notes.has_more, true);
	assert.equal(calls.at(-1)[0].limit, 200);
	assert.equal((await searchMcp(host, { ...input, page: 3 })).notes.hits[0].document.id, 'notes200');
});

test('a publication during the final cursor request invalidates the page even when the boundary ID matches', async (t) => {
	const host = 'interleaved';
	const { perform } = fixture(t, host, [4, 0]);
	const input = { query: '*', types: ['notes', 'memory'], max_results: 2 };
	await importDocuments(host, 'notes', [{ id: 'first' }]);
	const pagination = {};
	await searchMcp(host, input, { pagination });
	perform.mock.mockImplementationOnce(async () => {
		await removeDocumentsByIds(host, 'notes', ['changed']);
		const hits = ['notes1', 'notes0', 'notes3'].map((id) => ({ document: { id } }));
		return { results: [{ found: 4, hits }] };
	});
	await assert.rejects(searchMcp(host, { ...input, cursor: pagination.next_cursor }), { code: 'invalid_cursor' });
});

test('a concurrent publication on the first page reports a changed search without blaming a cursor', async (t) => {
	const host = 'first-page-race';
	const { get } = fixture(t, host, [4, 0]);
	get.mock.mockImplementationOnce(() => ({ select: () => ({ lean: async () => ({ index_revision: 'earlier' }) }) }));
	const pagination = {};
	await assert.rejects(searchMcp(host, { query: '*', types: ['notes', 'memory'], max_results: 2 }, { pagination }), { status: 409, code: 'search_changed' });
	assert.equal(pagination.next_cursor, undefined);
});

test('direct MCP endpoint preserves filters and project isolation on broad and typed searches', async t => {
	const { request, calls } = fixture(t, 'direct-v4');
	const scoped = { query: 'specific', mode: 'keyword', per_page: 2, project_id: project, options: undefined };
	const restricted = { authMethod: 'mcp-bridge', oauthScopes: 'mcp:read' };
	const response = await request('/search/mcp', { ...scoped, types: ['notes','memory','emails'], max_results: 1 }, restricted);
	assert.equal(response.mcp_retrieval_version, 5);
	assert.deepEqual(Object.keys(response.results), ['notes', 'memory']);
	assert.ok(response.next_cursor);
	assert.ok(calls[0].every(search => search.filter_by.includes(project) && search.query_by !== 'embedding'));
	const count = calls.length;
	assert.equal((await request('/search/mcp', { ...scoped, type: 'emails' }, restricted)).error, 'Email access required');
	assert.equal(calls.length, count);
	const typed = await request('/search/mcp', { ...scoped, type: 'memory' }, restricted);
	assert.equal(typed.results.hits.length, 2);
	assert.equal(calls.at(-1).length, 1);
	await assert.rejects(request('/search/mcp', { ...scoped, type: 'memory', query: 'type:notes' }), { status: 400 });
});

test('closing an MCP API request aborts the active Typesense search without a retry', async (t) => {
	const { request, perform } = fixture(t, 'disconnected');
	const response = new EventEmitter();
	perform.mock.mockImplementation(async (_body, _params, { abortSignal }) => {
		assert.equal(abortSignal.aborted, false);
		response.emit('close');
		abortSignal.throwIfAborted();
	});
	await assert.rejects(request('/search/mcp', { type: 'notes', query: 'test' }, {}, response), { name: 'AbortError' });
	assert.equal(perform.mock.callCount(), 1);
});

test('compact API passages use bounded current source text with both edges and preserve legacy hits', async t => {
	const host = 'source-passage';
	const { perform, request } = fixture(t, host);
	const id = 'a'.repeat(24);
	const revision = new Date('2026-12-01T12:00:00.713Z');
	const text = '🎉'.repeat(250) + ' Never ship to production. Release cadence: Ship every Friday. Staging only. ' + '🗓️'.repeat(300);
	const chars = Array.from(text);
	const claim = 'published-revision';
	const [document] = toIndexDocs('notes', { _id: id, project, updatedAt: revision, text_content: text }, claim);
	const hit = { document };
	perform.mock.mockImplementation(async () => ({ results: [{ found: 1, hits: [hit] }] }));
	let current = { _id: id, host_id: host, project, index_claim: claim, is_indexed: true, tags: ['release'] };
	const read = t.mock.method(Note, 'findOne', (filter) => ({
		select: ({ updatedAt, text_content: { $substrCP: [source, offset, limit] } }) => ({
			setOptions: ({ timeoutMS }) => ({
				lean: async () => {
					assert.equal(updatedAt, 1);
					assert.equal(limit, 480);
					assert.equal(timeoutMS, 200);
					assert.equal(source.$ifNull[0], '$text_content');
					const { in_trash, tags, ...identity } = filter;
					assert.deepEqual(in_trash, { $ne: true });
					assert.deepEqual(tags, { $all: ['release'] });
					if (current.in_trash || tags.$all.some(tag => !current.tags.includes(tag)) ||
						Object.entries(identity).some(([key, value]) => current[key] !== value)) return null;
					return { updatedAt: current.updatedAt ?? revision, total_chars: chars.length, text_content: chars.slice(offset, offset + limit).join('') };
				}
			})
		})
	}));
	const input = { query: 'release cadence', mode: 'keyword', project_id: project, tags: ['release'], type: 'notes' };
	const search = async (path, args) => {
		const { results } = await request(path, args);
		return (results.notes || results).hits[0].document;
	};
	const legacy = await search('/search/mcp', input);
	assert.equal(read.mock.callCount(), 0);
	const optedIn = { ...input, include_passages: true };
	const { source_passage: passage, ...compact } = await search('/search/mcp', optedIn);
	assert.deepEqual(compact, legacy);
	assert.equal(compact.claim, undefined);
	assert.equal(compact.source_id, id);
	assert.equal(compact.match_offset, 277);
	assert.deepEqual(passage, {
		field: 'text_content', revision: revision.toISOString(), offset: 97, end_offset: 577, total_chars: chars.length,
		text: chars.slice(97, 577).join(''), clipped_left: true, clipped_right: true, position: 'literal'
	});
	assert.match(passage.text, /Never ship to production\. Release cadence: Ship every Friday\. Staging only\./);
	const knowledge = await search('/search/knowledge', { ...optedIn, type: undefined, types: ['notes'] });
	assert.deepEqual(knowledge.source_passage, passage);
	assert.deepEqual((await search('/notes/search', optedIn)).source_passage, passage);
	const approximate = await search('/search/mcp', { ...optedIn, query: 'rollout schedule', mode: 'semantic' });
	assert.equal(approximate.match_offset, 0);
	assert.equal(approximate.source_passage.position, 'approximate');
	assert.equal(approximate.source_passage.offset, 0);
	hit.highlight = { title: { snippet: 'Release cadence' } };
	const missing = await search('/search/mcp', optedIn);
	assert.equal(missing.match_offset, undefined);
	assert.equal(missing.source_passage.position, 'missing');
	for (const mismatch of [{ index_claim: 'newer-same-second' }, { updatedAt: new Date('2026-12-01T12:00:01.001Z') },
		{ project: 'b'.repeat(24) }, { host_id: 'another-tenant' }, { _id: 'c'.repeat(24) }, { is_indexed: false }, { in_trash: true }, { tags: [] }]) {
		const original = current;
		current = { ...current, ...mismatch };
		assert.equal((await search('/search/mcp', optedIn)).source_passage, null, JSON.stringify(mismatch));
		current = original;
	}
	delete document.claim;
	const reads = read.mock.callCount();
	assert.equal((await search('/search/mcp', optedIn)).source_passage, null);
	assert.equal(read.mock.callCount(), reads);
});

test('requesting passages verifies at most three returned memories and does not change the hit list', async t => {
	const host = 'passage-cap';
	const { perform, request } = fixture(t, host);
	const updatedAt = new Date('2026-12-01T12:00:00.713Z');
	const content = 'Release cadence: Ship every Friday. Staging only.';
	const hits = [1, 2, 3, 4].map(i => ({ document: toIndexDocs('memory', { _id: String(i).repeat(24), project, updatedAt, content }, 'claim')[0] }));
	perform.mock.mockImplementation(async () => ({ results: [{ found: 4, hits }] }));
	const reads = t.mock.method(Memory, 'findOne', () => ({ select: ({ text_content }) => {
		assert.equal(text_content.$substrCP[0].$ifNull[0], '$content');
		return { setOptions: () => ({ lean: async () => ({ updatedAt, text_content: content, total_chars: content.length }) }) };
	} }));
	const { results } = await request('/memories/search', { query: 'release cadence', include_passages: true });
	const delivered = slimSearchResults(results, { type: 'memory' }).hits;
	assert.deepEqual(delivered.map(({ id }) => id), hits.map(({ document }) => document.source_id));
	assert.deepEqual(delivered.map(hit => hit.source_passage?.text), [content, content, content, undefined]);
	assert.equal(reads.mock.callCount(), 3);
});

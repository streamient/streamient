import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { Tenant } from '../modules/tenancy.js';
import { buildCollectionName, bulkIndexDocuments, syncCrawledPageProject, getTypesenseClient, getIndexedPage, reindexHost, searchCollection, searchGraphSimilarity, searchMcp } from '../modules/typesense.js';

const integration = { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 60000 };

async function isolatedIndex(t) {
	assert.ok(process.env.MONGO_URI);
	// Do not share the process-wide Mongo emitter across disposable databases.
	const adapter = config.socketIO.adapter;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.socketIO.adapter = adapter; });
	const dbName = `streamient_index_claim_test_${crypto.randomUUID().replaceAll('-', '')}`;
	const hostId = crypto.randomBytes(12).toString('hex');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	const client = getTypesenseClient();
	t.after(async () => {
		try {
			for (const type of ['notes', 'memory', 'urls', 'pages', 'emails', 'vault_files']) {
				try { await client.collections(buildCollectionName(type, hostId)).delete(); } catch (err) { if (err.httpStatus !== 404) throw err; }
			}
		} finally {
			await mongoose.connection.dropDatabase();
			await mongoose.disconnect();
		}
	});
	await Promise.all([Note.init(), Project.init(), Tenant.init()]);
	const owner = new mongoose.Types.ObjectId();
	await Tenant.create({ host_id: hostId, name: 'Isolated index test', owner });
	const project = await Project.create({ host_id: hostId, name: 'Index', owner });
	return { hostId, client, owner, project };
}

test('lost import responses remove only the failed batch from the real search index', integration, async (t) => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const notes = await Note.create(['keep', 'uncertain one', 'uncertain two'].map((title) => ({ host_id: hostId, project: project._id, owner, title, text_content: title })));
	assert.equal((await bulkIndexDocuments(hostId, 'notes', [notes[0]]))[0].success, true);
	const documents = client.collections(buildCollectionName('notes', hostId)).documents();
	const originalImport = documents.import;
	try {
		documents.import = async function (...args) {
			await originalImport.apply(this, args);
			throw new Error('Lost import response');
		};
		const results = await bulkIndexDocuments(hostId, 'notes', notes.slice(1));
		assert.deepEqual(results.map((row) => row.success), [false, false]);
		const hits = await documents.search({ q: '*', query_by: 'title', include_fields: 'title' });
		assert.deepEqual(hits.hits.map((hit) => hit.document.title), ['keep']);
	} finally {
		documents.import = originalImport;
	}
});

test('real Mongo and Typesense preserve a fresh publication after a delayed stale import', integration, async (t) => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const old = await Note.create({ host_id: hostId, project: project._id, owner, title: 'Old A', text_content: 'Old content. '.repeat(600) });
	// Existing installations can publish before the scheduler patches their schema.
	await client.collections().create({ name: buildCollectionName('notes', hostId), fields: [{ name: 'title', type: 'string' }] });
	const documents = client.collections(buildCollectionName('notes', hostId)).documents();
	const search = async () => (await documents.search({ q: '*', query_by: 'title', filter_by: `source_id:=\`${old._id}\``, exclude_fields: 'embedding', per_page: 250 })).hits.map((hit) => hit.document);
	const originalImport = documents.import;
	let started, release;
	const waiting = new Promise((resolve) => { started = resolve; });
	const gate = new Promise((resolve) => { release = resolve; });
	let first = true;
	documents.import = async function (...args) { if (first) { first = false; started(); await gate; } return originalImport.apply(this, args); };
	let stale;
	try {
		stale = bulkIndexDocuments(hostId, 'notes', [old.toObject()]);
		await Promise.race([waiting, stale.then(() => { throw new Error('Publication ended before the import gate'); })]);
		const fresh = await Note.findOneAndUpdate({ _id: old._id, host_id: hostId }, { $set: { title: 'Fresh B', text_content: 'Fresh content. '.repeat(600), updatedAt: new Date(Date.now() + 1000), is_indexed: false } }, { returnDocument: 'after', timestamps: false }).lean();
		assert.equal((await bulkIndexDocuments(hostId, 'notes', [fresh]))[0].success, true);
		release();
		assert.equal((await stale)[0].success, false);
		const stored = await Note.findOneAndUpdate({ _id: old._id }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
		const hits = await search();
		assert.equal(stored.is_indexed, true);
		assert.ok(hits.length > 1);
		assert.ok(hits.every((doc) => doc.claim === stored.index_claim && doc.title === 'Fresh B' && doc.id.startsWith(`${old._id}_${stored.index_claim}`)));

		// Recreate a legacy-only fixture to exercise exact-ID migration on the real server.
		await documents.delete({ filter_by: `source_id:=\`${old._id}\`` });
		const legacy = { ...hits[0], id: String(old._id), chunk_index: 0, chunk_count: 1 };
		delete legacy.claim;
		await originalImport.call(documents, [legacy], { action: 'upsert' });
		await Note.updateOne({ _id: old._id }, { $set: { index_claim: null, is_indexed: false } }, { timestamps: false });
		assert.equal((await bulkIndexDocuments(hostId, 'notes', [fresh]))[0].success, true);
		assert.ok((await search()).every((doc) => doc.claim && doc.id !== String(old._id)));
		await assert.rejects(() => client.collections(buildCollectionName('notes', hostId)).documents(String(old._id)).retrieve(), (err) => err.httpStatus === 404);

		// Interrupt two successive cleanups after Mongo advances the claim. Both
		// retries must retain the earliest token until its chunks are removed.
		const displaced = (await search())[0].claim;
		const interrupted = await Note.findOneAndUpdate({ _id: old._id }, { $set: { title: 'After interruption', is_indexed: false } }, { returnDocument: 'after' }).lean();
		const originalDelete = documents.delete;
		documents.delete = async function (params) {
			if (params.filter_by.includes(displaced)) throw Object.assign(new Error('Interrupted cleanup'), { httpStatus: 400 });
			return originalDelete.call(this, params);
		};
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				await assert.rejects(() => bulkIndexDocuments(hostId, 'notes', [interrupted]), /Interrupted cleanup/);
				assert.ok((await search()).some((doc) => doc.claim === displaced));
			}
		} finally {
			documents.delete = originalDelete;
		}
		const retried = await bulkIndexDocuments(hostId, 'notes', [interrupted]);
		assert.equal(retried[0].success, true);
		assert.ok((await search()).every((doc) => doc.claim !== displaced && doc.title === 'After interruption'));

		// A previous publication lost its cleanup, then the source was permanently deleted.
		const current = await search();
		assert.ok(current.length > 0);
		await originalImport.call(documents, [hits[0]], { action: 'upsert' });
		assert.equal((await search()).length, current.length + 1);
		await reindexHost(hostId, { Note });
		assert.deepEqual((await search()).map(doc => doc.id).sort(), current.map(doc => doc.id).sort());
		await Note.deleteOne({ _id: old._id });
		await reindexHost(hostId, { Note });
		assert.deepEqual(await search(), []);
	} finally {
		release();
		if (stale) await stale.catch(() => {});
		documents.import = originalImport;
	}
});

test('real MCP search groups chunks before semantic, keyword, tag-only and budget pagination', integration, async (t) => {
	const { hostId, owner, project } = await isolatedIndex(t);
	const base = { host_id: hostId, owner, project: project._id, tags: ['api', 'stable'] };
	const notes = await Note.create([
		{ ...base, title: 'Release process', text_content: 'Deploy the server. '.repeat(450) + 'zebracode' },
		{ ...base, title: 'Second process', text_content: 'Deploy the app next.' },
		{ ...base, title: 'Trashed', text_content: 'Deploy', in_trash: true },
		{ ...base, title: 'Wrong tag', text_content: 'Deploy', tags: ['api', 'unstable'] },
		{ ...base, title: 'Wrong project', text_content: 'Deploy', project: new mongoose.Types.ObjectId() },
	]);
	const memory = await Memory.create({ ...base, title: 'Release decisions', content: 'Deploy only after testing.' });
	const imported = await bulkIndexDocuments(hostId, 'notes', notes.map((note) => note.toObject()));
	assert.ok(imported.every((result) => result.success));
	assert.ok((await bulkIndexDocuments(hostId, 'memory', [memory.toObject()]))[0].success);
	const related = await searchGraphSimilarity(hostId, notes.slice(0, 2).map((doc) => ({ name: doc.title, type: 'notes', project_id: String(project._id) })));
	for (const outcome of related) {
		assert.ifError(outcome.error);
		assert.ok(outcome.result.hits.some(({ document }) => String(notes[0]._id) === document.id || String(notes[1]._id) === document.id));
	}
	const filters = { project_id: String(project._id), tags: base.tags, types: ['notes', 'memory'] };
	const expected = notes.slice(0, 2).map((note) => String(note._id)).sort();
	for (const query of ['Deploy', '']) {
		const ids = [];
		for (const page of [1, 2]) {
			const { notes } = await searchMcp(hostId, { ...filters, query, page, per_page: 1 });
			assert.equal(notes.found, 2);
			assert.equal(notes.has_more, page === 1);
			assert.ok(notes.hits[0].document.excerpt);
			ids.push(notes.hits[0].document.id);
		}
		assert.deepEqual(ids.sort(), expected);
	}
	const result = await searchMcp(hostId, { ...filters, types: ['notes'], mode: 'keyword', query: 'zebracode' }, { type: 'notes' });
	assert.equal(result.found, 1);
	assert.match(result.hits[0].document.excerpt, /zebracode/);
	const seen = [];
	const input = { ...filters, query: 'Deploy', max_results: 1 };
	let cursor;
	for (const page of [1, 2, 3]) {
		const pagination = {};
		const results = await searchMcp(hostId, { ...input, page }, { userId: owner, pagination });
		if (page > 1) assert.deepEqual(await searchMcp(hostId, { ...input, cursor }, { userId: owner }), results);
		cursor = pagination.next_cursor;
		assert.equal(Boolean(cursor), page < 3);
		const hits = Object.values(results).flatMap((group) => group.hits);
		assert.equal(hits.length, 1);
		seen.push(hits[0].document.id);
	}
	assert.deepEqual(seen.sort(), [...expected, String(memory._id)].sort());
	const pagination = {};
	await searchMcp(hostId, input, { userId: owner, pagination });
	assert.ok(pagination.next_cursor);
	const before = await Tenant.findOne({ host_id: hostId }).select('index_revision').lean();
	assert.ok(before.index_revision);
	assert.ok((await bulkIndexDocuments(hostId, 'memory', [memory.toObject()]))[0].success);
	await assert.rejects(searchMcp(hostId, { ...input, cursor: pagination.next_cursor }, { userId: owner }), { code: 'invalid_cursor' });
});

test('populated pre-chunk pages stay searchable and keep their parent on read', integration, async (t) => {
	const { hostId, project, client } = await isolatedIndex(t);
	const name = buildCollectionName('pages', hostId);
	const fields = ['url', 'parent_url_id', 'title', 'text_content', 'project_id', 'crawled_at'].map((field) => ({ name: field, type: field === 'crawled_at' ? 'int64' : 'string', facet: field.endsWith('_id') }));
	await client.collections().create({ name, fields, default_sorting_field: 'crawled_at' });
	const parent = String(new mongoose.Types.ObjectId());
	for (const id of ['page-a', 'page-b']) await client.collections(name).documents().create({ id, title: 'Legacy', text_content: 'Body ' + id, project_id: String(project._id), parent_url_id: parent, url: 'https://example.org/' + id, crawled_at: Date.now() });
	const { pages } = await searchMcp(hostId, { query: 'Legacy', mode: 'keyword', types: ['pages'] });
	assert.equal(pages.hits.length, 2);
	const { id, parent_url_id } = pages.hits[0].document;
	assert.equal(parent_url_id, parent);
	assert.equal((await getIndexedPage(hostId, parent, id)).text_content, 'Body ' + id);
	assert.equal(await getIndexedPage(hostId, 'different-parent', id), null);
});

test('MCP API guards edits and reads only active vault text for this account', integration, async (t) => {
	const { hostId, project, owner } = await isolatedIndex(t);
	const { default: api } = await import('../routes/api.js');
	const { ObsidianFile } = await import('../model/obsidian_file.js');
	const request = async (method, path, id, options = {}) => {
		const route = api.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]).route;
		const req = { host_id: hostId, method: method.toUpperCase(), params: { id: String(id) }, body: {}, headers: { 'x-mcp-client': 'integration' }, query: { mcp: 'true' }, ...options };
		const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
		for (const { handle } of route.stack) {
			let next = false;
			await handle(req, res, () => { next = true; });
			if (!next) break;
		}
		return res;
	};
	const base = { host_id: hostId, project: project._id, owner, title: 'Initial' };
	for (const [Model, resource, path] of [[Note, 'note', '/notes/:id'], [Memory, 'memory', '/memories/:id']]) {
		const item = await Model.create(base);
		const read = (await request('get', path, item._id)).body[resource];
		assert.equal(read.html, undefined);
		const expected_updated_at = read.updatedAt.toISOString();
		const edit = (title) => request('put', path, item._id, { body: { title, expected_updated_at } });
		const edits = await Promise.all([edit('Left'), edit('Right')]);
		assert.deepEqual(edits.map((res) => res.statusCode).sort(), [200, 409]);
		assert.equal(edits.find((res) => res.statusCode === 409).body.code, 'stale_record');
		assert.ok(edits.find((res) => res.statusCode === 200).body[resource].updatedAt > read.updatedAt);
		assert.equal((await request('put', path, item._id, { body: { expected_updated_at: 'invalid' } })).statusCode, 400);
	}
	const { Url } = await import('../model/url.js');
	const url = await Url.create({ ...base, url: 'https://example.org', text_content: 'A🎉BC' });
	const readUrl = await request('get', '/urls/:id', url._id, { query: { mcp: 'true', offset: '1', limit: '1' } });
	assert.equal(readUrl.body.url.text_content, '🎉');
	assert.equal(readUrl.body.url.next_offset, 2);
	assert.equal(readUrl.body.url.total_chars, 4);
	const editUrl = (title, path) => request('put', path, url._id, { body: { title, expected_updated_at: readUrl.body.url.updatedAt.toISOString() } });
	const urlEdits = await Promise.all([editUrl('Left', '/urls/:id'), editUrl('Right', '/urls/:id/guarded')]);
	assert.deepEqual(urlEdits.map(res => res.statusCode).sort(), [200, 409]);
	assert.equal(urlEdits.find(res => res.statusCode === 409).body.code, 'stale_record');
	assert.ok(urlEdits.find(res => res.statusCode === 200).body.url.updatedAt > readUrl.body.url.updatedAt);
	await Url.updateOne({ _id: url._id }, { $set: { in_trash: true } });
	assert.equal((await request('put', '/urls/:id', url._id, { body: { title: 'Ignored' } })).statusCode, 404);
	const created = (await request('post', '/notes', '', { userId: owner, body: { title: 'HTML', content: '<p>First &amp; last</p><p>Second</p><script>ignore</script>', text_content: 'stale', project: project._id } })).body.note;
	assert.equal(created.text_content, 'First & last Second');
	const editNote = (body) => request('put', '/notes/:id', created._id, { body });
	assert.equal((await editNote({ text_content: 'Hidden' })).body.code, 'note_content_required');
	assert.equal((await editNote({ markdown_content: '# Silent failure' })).body.code, 'markdown_requires_linked_note');
	assert.equal((await editNote({ expected_updated_at: created.updatedAt.toISOString() })).body.code, 'empty_note_update');
	const updated = (await editNote({ content: '<div>New<br>zebranote</div>', expected_updated_at: created.updatedAt.toISOString() })).body.note;
	assert.equal(updated.text_content, 'New zebranote');
	assert.ok((await bulkIndexDocuments(hostId, 'notes', [updated]))[0].success);
	assert.equal((await searchMcp(hostId, { mode: 'keyword', query: 'zebranote' }, { type: 'notes' })).found, 1);
	assert.equal((await editNote({ content: '<p>Other</p>', text_content: 'Explicit' })).body.note.text_content, 'Other');
	const file = await ObsidianFile.create({ ...base, path: 'folder/test.pdf', modified_at: new Date(), connection: new mongoose.Types.ObjectId(), kind: 'document', extraction_status: 'complete', text_content: 'A🎉BC' });
	const read = (options) => request('get', '/vault-files/:id', file._id, options);
	const first = (await read({ query: { limit: '2' } })).body.file;
	assert.equal(first.text_content, 'A🎉');
	assert.equal(first.next_offset, 2);
	assert.equal(first.total_chars, 4);
	assert.equal(first.has_more, true);
	const last = (await read({ query: { offset: '2' } })).body.file;
	assert.equal(last.text_content, 'BC');
	assert.equal(last.next_offset, null);
	assert.equal((await read({ query: { offset: String(Number.MAX_SAFE_INTEGER) } })).body.file.text_content, '');
	assert.equal((await read({ host_id: 'other' })).statusCode, 404);
	assert.equal((await read({ authMethod: 'mcp-bridge', oauthScopes: '' })).statusCode, 403);
	for (const query of [{ limit: '20001' }, { limit: '0' }, { offset: '-1' }, { offset: ['1', '2'] }]) assert.equal((await read({ query })).statusCode, 400);
	await ObsidianFile.updateOne({ _id: file._id }, { $set: { in_trash: true } });
	assert.equal((await read()).statusCode, 404);
});

test('manual resync keeps prior pages after a lost import response and retires them after success', integration, async t => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const { Url } = await import('../model/url.js');
	const { crawlSite } = await import('../modules/crawler.js');
	const { ensureCollections, importDocuments, listIndexedPages, toIndexDocs } = await import('../modules/typesense.js');
	await ensureCollections(hostId, { types: ['pages'] });
	const { load } = await import('cheerio');
	const parent = await Url.create({ host_id: hostId, project: project._id, owner, url: 'https://example.org/', crawl_enabled: true });
	const old = Array.from({ length: 80 }, (_, i) => ({ id: 'old-' + i, parent_url_id: String(parent._id), project_id: String(project._id), title: 'Before', url: parent.url + i, text_content: 'Original', crawled_at: 1 }));
	const seeded = await bulkIndexDocuments(hostId, 'pages', old);
	assert.ok(seeded.every(row => row.success), seeded.find(row => !row.success)?.error);
	const documents = client.collections(buildCollectionName('pages', hostId)).documents();
	const hits = async () => (await documents.search({ q: '*', query_by: 'title', include_fields: 'title', per_page: 100 })).hits.map(hit => hit.document.title);
	class LocalCrawler {
		constructor(options) { this.options = options; }
		async run([url]) {
			await this.options.requestHandler({ request: { url, loadedUrl: url + 'start' }, $: load('<title>After</title><main>New page</main>'), response: { statusCode: 200, headers: { 'content-type': 'text/html' } }, enqueueLinks: async () => {} });
		}
	}
	const deps = { CheerioCrawler: LocalCrawler, resetFailed: true };
	await assert.rejects(crawlSite(parent, { ...deps, importDocuments: async (...args) => {
		await importDocuments(...args);
		throw new Error('Lost import response');
	} }), /Lost import response/);
	assert.deepEqual(await hits(), Array(80).fill('Before'));
	const overlap = toIndexDocs('pages', { ...old[0], title: 'Newer', crawled_at: 2 }, 'overlap');
	assert.ok((await importDocuments(hostId, 'pages', overlap))[0].success);
	const listed = await listIndexedPages(hostId, String(parent._id));
	assert.equal(listed.found, 80);
	assert.equal(listed.hits.length, 80);
	assert.equal(listed.hits[0].document.title, 'Newer');
	const retry = await Url.findById(parent._id).lean();
	assert.equal(await crawlSite(retry, deps), 1);
	assert.deepEqual(await hits(), ['After']);
});

test('page windows follow project moves without recrawling or reassigning other parents', integration, async (t) => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const { Url } = await import('../model/url.js');
	const { updateUrl } = await import('../services/url_service.js');
	const destination = await Project.create({ host_id: hostId, owner, name: 'Destination' });
	const parent = await Url.create({ host_id: hostId, project: project._id, owner, url: 'https://example.org' });
	const parentId = String(parent._id);
	assert.ok((await bulkIndexDocuments(hostId, 'urls', [parent.toObject()]))[0].success);
	const text = '🎉'.repeat(2799) + 'Boundary' + 'J'.repeat(6000);
	const page = { id: 'page-a', title: 'Zebrachapter', text_content: text, project_id: String(project._id), parent_url_id: parentId, url: 'https://example.org/chapter', crawled_at: Date.now() };
	const result = await bulkIndexDocuments(hostId, 'pages', [page, { ...page, id: 'page-b', parent_url_id: String(new mongoose.Types.ObjectId()) }]);
	assert.ok(result.every((item) => item.success));
	const lookup = async (project_id) => (await searchMcp(hostId, { query: 'Zebrachapter', mode: 'keyword', project_id: String(project_id), types: ['pages'] })).pages.hits.map((hit) => hit.document.id).sort();
	assert.deepEqual(await lookup(project._id), ['page-a', 'page-b']);
	const moved = await updateUrl(hostId, parentId, { project: destination._id });
	assert.deepEqual(await lookup(project._id), ['page-b']);
	assert.deepEqual(await lookup(destination._id), ['page-a']);
	const window = await getIndexedPage(hostId, parentId, page.id, { range: { offset: 2800, limit: 7 } });
	assert.equal(window.text_content, 'oundary');
	assert.equal(window.total_chars, Array.from(text).length);
	assert.equal((await getIndexedPage(hostId, parentId, page.id)).text_content, text);
	const retry = await Url.findOneAndUpdate({ _id: parent._id, host_id: hostId }, { $set: { page_project_pending: crypto.randomUUID(), project: project._id, is_indexed: false } }, { returnDocument: 'after' }).lean();
	// Replay an older move after the repair ran but before the publisher marks completion.
	const documents = client.collections(buildCollectionName('urls', hostId)).documents();
	const original = documents.import;
	const delayed = t.mock.method(documents, 'import', async function (...args) {
		await syncCrawledPageProject(moved);
		return original.apply(this, args);
	});
	assert.equal((await bulkIndexDocuments(hostId, 'urls', [retry]))[0].success, false);
	delayed.mock.restore();
	const queued = await Url.findOneAndUpdate({ _id: parent._id, host_id: hostId, is_indexed: false }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
	assert.ok(queued.page_project_pending);
	assert.ok((await bulkIndexDocuments(hostId, 'urls', [queued]))[0].success);
	assert.deepEqual(await lookup(project._id), ['page-a', 'page-b']);
});

test('a failed disable cleanup leaves the saved URL queued until indexing safely removes only its pages', integration, async t => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const { Url } = await import('../model/url.js');
	const { default: api } = await import('../routes/api.js');
	const { cleanupDisabledPages } = await import('../modules/typesense.js');
	const active = await Url.create({ host_id: hostId, project: project._id, owner, url: 'https://example.org', crawl_enabled: true });
	const parent = String(active._id);
	assert.ok((await bulkIndexDocuments(hostId, 'urls', [active.toObject()]))[0].success);
	const page = { id: 'one', title: 'Example', text_content: 'Text', project_id: String(project._id), parent_url_id: parent, url: 'https://example.org/one', crawled_at: Date.now() };
	assert.ok((await bulkIndexDocuments(hostId, 'pages', [page]))[0].success);
	const documents = client.collections(buildCollectionName('pages', hostId)).documents();
	const failure = t.mock.method(documents, 'export', async () => { throw new Error('temporary failure'); });
	const handler = api.stack.find(({ route }) => route?.path === '/urls/:id' && route.methods.put).route.stack.at(-1).handle;
	const result = await handler({ host_id: hostId, params: { id: parent }, query: { mcp: 'true' }, headers: { 'x-mcp-client': 'test' }, body: { crawl_enabled: false } }, { json: data => data });
	assert.equal(result.url.cleanup_pending, true);
	assert.equal(result.url.crawl_enabled, false);
	assert.match(result.url.cleanup_warning, /retry/);
	const pending = await Url.findOneAndUpdate({ _id: active._id, host_id: hostId, is_indexed: false }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
	assert.ok(pending.page_cleanup_pending);
	const other = await Url.create({ host_id: hostId, project: project._id, owner, url: 'https://example.org/other' });
	const batch = await bulkIndexDocuments(hostId, 'urls', [other.toObject(), pending]);
	assert.equal(batch[0].success, true);
	assert.equal(batch[1].error, 'page_cleanup_failed');
	const indexed = await client.collections(buildCollectionName('urls', hostId)).documents().search({ q: '*', query_by: 'url', include_fields: 'source_id' });
	assert.deepEqual(new Set(indexed.hits.map(hit => hit.document.source_id)), new Set([parent, String(other._id)]));
	failure.mock.restore();
	assert.ok((await bulkIndexDocuments(hostId, 'urls', [pending]))[0].success);
	assert.equal(await getIndexedPage(hostId, parent, page.id), null);
	const enabled = await Url.findOneAndUpdate({ _id: active._id, host_id: hostId, page_cleanup_pending: null }, { $set: { crawl_enabled: true } }, { returnDocument: 'after' }).lean();
	assert.ok(enabled);
	assert.ok((await bulkIndexDocuments(hostId, 'pages', [page]))[0].success);
	assert.equal(await cleanupDisabledPages(pending), 0);
	assert.equal((await getIndexedPage(hostId, parent, page.id)).text_content, 'Text');
});

test('v4 search hints open matching Unicode passages and graph writes fence both endpoints', integration, async t => {
	const { hostId, owner, project } = await isolatedIndex(t);
	const { Url } = await import('../model/url.js');
	const { Email } = await import('../model/email.js');
	const { GraphLink } = await import('../model/graph_link.js');
	const { createLink } = await import('../services/graph_service.js');
	const { getEmail } = await import('../services/email_ingest_service.js');
	const { getUrl } = await import('../services/url_service.js');
	const { slimSearchResults } = await import('../apps/mcp/tools/search-results.js');
	await GraphLink.init();
	const base = { host_id: hostId, project: project._id, owner };
	const query = 'zebraunicode';
	const prefix = '😀 '.repeat(6100);
	const body = prefix + query + ' evidence';
	const url = await Url.create({ ...base, url: 'https://example.org/long', text_content: body });
	const email = await Email.create({ ...base, subject: 'Test', text_content: 'Body', attachment_text_content: body });
	for (const [type, doc] of [['urls', url], ['emails', email]]) {
		assert.ok((await bulkIndexDocuments(hostId, type, [doc.toObject()]))[0].success);
		const result = await searchMcp(hostId, { query, mode: 'keyword', types: [type], project_id: String(project._id) });
		const [hit] = slimSearchResults(result)[type].hits;
		assert.equal(hit.match_offset, Array.from(prefix).length);
		const { id, attachment_only, attachment_offset, offset } = hit.read_args;
		const range = { offset: attachment_offset ?? offset, limit: query.length };
		const section = type === 'urls' ? await getUrl(hostId, id, { mcp: true, range }) : (await getEmail(hostId, id, { mcp: true, range, attachmentOnly: attachment_only })).attachment_text;
		assert.equal(section.text_content, query);
	}
	const edge = { source_type: 'urls', source_id: url._id, target_type: 'emails', target_id: email._id };
	const link = await createLink(owner, hostId, edge);
	assert.equal(String(link.source_id), String(url._id));
	await Email.updateOne({ _id: email._id }, { $set: { in_trash: true } });
	await assert.rejects(createLink(owner, hostId, edge), /Target item not found/);
	const fenced = await Url.findOneAndUpdate({ _id: url._id }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).lean();
	assert.equal(fenced.__v, url.__v + 1);
	assert.deepEqual(fenced.updatedAt, url.updatedAt);
});

test('v5 search jumps to matching Unicode text in notes, memories and email bodies', integration, async t => {
	const { hostId, owner, project } = await isolatedIndex(t);
	const { Email } = await import('../model/email.js');
	const { getEmail } = await import('../services/email_ingest_service.js');
	const { getMemory } = await import('../services/memory_service.js');
	const { getNote } = await import('../services/note_service.js');
	const { slimSearchResults } = await import('../apps/mcp/tools/search-results.js');
	const base = { host_id: hostId, project: project._id, owner };
	const prefix = '😀 '.repeat(6100);
	const query = 'zebraunicode';
	const body = prefix + query + ' evidence';
	const note = await Note.create({ ...base, title: 'Note', text_content: body });
	const memory = await Memory.create({ ...base, title: 'Memory', content: body });
	const email = await Email.create({ ...base, subject: 'Email', text_content: body });
	for (const [type, doc, read] of [['notes', note, getNote], ['memory', memory, getMemory], ['emails', email, getEmail]]) {
		assert.ok((await bulkIndexDocuments(hostId, type, [doc.toObject()]))[0].success);
		const result = await searchMcp(hostId, { query, mode: 'keyword', types: [type], project_id: String(project._id) });
		const [hit] = slimSearchResults(result, { retrievalVersion: 5 })[type].hits;
		assert.equal(hit.match_offset, Array.from(prefix).length, type);
		const { id, offset } = hit.read_args;
		const range = { offset, limit: query.length };
		const section = await read(hostId, id, type === 'emails' ? { mcp: true, bodyRange: range } : { mcp: true, range });
		assert.equal((section.body_text || section).text_content, query, type);
	}
});

test('Memory Health keeps originals readable while merged search and undo follow live evidence', integration, async (t) => {
	const { hostId, owner, project } = await isolatedIndex(t);
	const issue = new mongoose.Types.ObjectId();
	const originals = await Memory.create(['Original one', 'Original two'].map((content) => ({ host_id: hostId, owner, project: project._id, title: 'Zebratest', content })));
	const search = (query) => searchMcp(hostId, { query, project_id: String(project._id), mode: 'keyword' }, { type: 'memory' });
	const publish = async (docs) => assert.ok((await bulkIndexDocuments(hostId, 'memory', docs)).every((r) => r.success));
	await publish(originals);
	assert.equal((await search('Zebratest')).found, 2);
	const setHealth = (undo) => Promise.all(originals.map((doc, i) => {
		const peer = originals[1 - i];
		const health = { issue, role: i ? 'merged' : 'primary', version: doc.updatedAt, peer: peer._id, peerType: 'memory', peerVersion: peer.updatedAt, content: i ? '' : 'Zebramerged answer' };
		const update = undo ? { $unset: { health: 1 }, $set: { is_indexed: false } } : { $set: { health, is_indexed: false } };
		return Memory.findOneAndUpdate({ host_id: hostId, _id: doc._id }, update, { timestamps: false, returnDocument: 'after' }).lean();
	}));
	const merged = await setHealth(false);
	assert.equal((await search('Zebratest')).found, 1);
	await publish(merged);
	for (const query of ['Zebratest', 'Zebramerged']) {
		const result = await search(query);
		assert.equal(result.found, 1);
		assert.equal(result.hits[0].document.id, String(originals[0]._id));
		assert.equal(result.hits[0].document.excerpt, 'Zebramerged answer');
	}
	assert.deepEqual(merged.map((d) => [d.content, d.health]), [['Original one', undefined], ['Original two', undefined]]);
	const restored = await setHealth(true);
	assert.doesNotMatch(JSON.stringify(await search('Zebratest')), /Zebramerged/);
	const pending = await searchCollection(hostId, 'memory', 'Zebramerged', { queryBy: 'title,content,health_answer', strict: true });
	assert.doesNotMatch(JSON.stringify(pending.hits), /Zebramerged/);
	await publish(restored);
	assert.equal((await search('Zebratest')).found, 2);
	assert.equal((await search('Zebramerged')).found, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { publishCrawledPages, cleanupCrawlPublications, bulkIndexCrawledPages } from '../modules/crawler.js';
import { publicationStore } from './helpers/crawl-publication.js';

function fixture() {
	const model = publicationStore();
	const parent = { _id: 'url', host_id: 'host', crawl_claim: null, crawl_claim_expires_at: null };
	const chunks = new Map();
	const matches = (query) => !parent.in_trash && (!query.crawl_claim || parent.crawl_claim === query.crawl_claim) && (!query.crawl_claim_expires_at || parent.crawl_claim_expires_at > query.crawl_claim_expires_at.$gt) && (!query.$or || !parent.crawl_claim || parent.crawl_claim_expires_at <= new Date());
	const deps = {
		CrawlPublication: model,
		Url: {
			findOneAndUpdate: (query, update) => ({ lean: async () => { if (!matches(query)) return null; Object.assign(parent, update.$set); return { ...parent }; } }),
			updateOne: async (query, update) => { if (parent.crawl_claim === query.crawl_claim) Object.assign(parent, update.$set); },
		},
		removeDocumentsByIds: async (_host, _type, ids) => { for (const id of ids) chunks.delete(id); },
		removeCrawledPages: async (_host, _ids, { claim }) => { for (const [id, token] of chunks) if (token === claim) chunks.delete(id); },
	};
	return { model, parent, chunks, deps };
}

for (const failure of ['later batch', 'final parent check']) test(`partial import cleanup survives ${failure} and failed deletion`, async () => {
	const { model, parent, chunks, deps } = fixture();
	chunks.set('old', 'previous');
	const remove = deps.removeCrawledPages;
	deps.removeCrawledPages = async () => { throw new Error('search offline'); };
	deps.bulkIndexCrawledPages = async (_host, input) => {
		await input.beforeImport(['old']);
		chunks.set(input.claim, input.claim);
		if (failure === 'later batch') throw new Error('batch failed');
		parent.in_trash = true;
		return { indexedCount: 1, attemptedCount: 1 };
	};
	await assert.rejects(publishCrawledPages(parent, {}, deps), /batch failed|lost ownership/);
	assert.equal(chunks.size, 2);
	assert.equal(model.rows.size, 1);
	deps.removeCrawledPages = remove;
	for (const row of model.rows.values()) row.retry_at = new Date(0);
	await cleanupCrawlPublications(deps);
	assert.deepEqual([...chunks.keys()], ['old']);
	assert.equal(model.rows.size, 1);
});

test('parent ownership excludes an overlapping publisher; replacement preserves newer chunks', async () => {
	const { parent, chunks, deps } = fixture();
	let unblock;
	let entered;
	const ready = new Promise((resolve) => { entered = resolve; });
	deps.bulkIndexCrawledPages = async (_host, input) => {
		await input.beforeImport([...chunks.keys()]);
		chunks.set(input.claim, input.claim);
		entered();
		await new Promise((resolve) => { unblock = resolve; });
		return { indexedCount: 1, attemptedCount: 1 };
	};
	const first = publishCrawledPages(parent, {}, deps);
	await ready;
	assert.equal(await publishCrawledPages(parent, {}, deps), null);
	unblock();
	await first;
	assert.equal(chunks.size, 1);
});

test('expired publisher cannot delete a newer claim; crash tombstone catches late imports', async () => {
	const { model, parent, chunks, deps } = fixture();
	let unblock;
	let entered;
	const ready = new Promise((resolve) => { entered = resolve; });
	let oldToken;
	deps.bulkIndexCrawledPages = async (_host, input) => {
		oldToken = input.claim;
		await input.beforeImport([]);
		entered();
		await new Promise((resolve) => { unblock = resolve; });
		chunks.set('late-old', input.claim);
		return { indexedCount: 1, attemptedCount: 1 };
	};
	const first = publishCrawledPages(parent, {}, deps);
	await ready;
	parent.crawl_claim_expires_at = new Date(0);
	model.rows.get(oldToken).expires_at = new Date(0);
	await cleanupCrawlPublications(deps);
	assert.equal(model.rows.size, 1);
	await publishCrawledPages(parent, {}, { ...deps, bulkIndexCrawledPages: async (_host, input) => { await input.beforeImport([]); chunks.set('new', input.claim); return { indexedCount: 1, attemptedCount: 1 }; } });
	unblock();
	await assert.rejects(first, /lost ownership/);
	assert.deepEqual([...chunks.keys()], ['new']);
});


test('real batch loop removes an earlier successful import when a later batch throws', async () => {
	const { parent, chunks, deps } = fixture();
	let batches = 0;
	chunks.set('old', 'previous');
	deps.bulkIndexCrawledPages = (host, input) => bulkIndexCrawledPages(host, input, {
		batchSize: 1,
		captureCrawledPageIds: async () => ['old'],
		removeDocumentsByIds: deps.removeDocumentsByIds,
		importDocuments: async (_host, _type, docs) => {
			if (++batches === 2) throw new Error('second batch failed');
			for (const doc of docs) chunks.set(doc.id, doc.claim);
			return docs.map(() => ({ success: true }));
		},
	});
	await assert.rejects(publishCrawledPages(parent, { urlId: 'url', projectId: 'project', crawledAt: 1, pages: ['a', 'b'].map((path) => ({ url: `https://example.com/${path}`, title: path, text_content: path })) }, deps), /second batch failed/);
	assert.equal(batches, 2);
	assert.deepEqual([...chunks.keys()], ['old']);
});

test('timed-out imports back off but still catch late writes without retiring displaced pages', async () => {
	const { model, parent, chunks, deps } = fixture();
	let claim;
	chunks.set('old', 'previous');
	deps.bulkIndexCrawledPages = async (_host, input) => {
		claim = input.claim;
		await input.beforeImport(['old']);
		throw new Error('request timed out');
	};
	await assert.rejects(publishCrawledPages(parent, {}, deps), /timed out/);
	const row = model.rows.get(claim);
	assert.deepEqual(row.displaced_ids, []);
	for (const id of ['late', 'later']) {
		chunks.set(id, claim);
		assert.ok(row.retry_at > new Date());
		await cleanupCrawlPublications(deps);
		assert.equal(chunks.get(id), claim);
		row.retry_at = new Date(0);
		await cleanupCrawlPublications(deps);
		assert.deepEqual([...chunks.keys()], ['old']);
		assert.equal(model.rows.size, 1);
	}
});

test('a failed chunk preserves the previous publication through recovery', async () => {
	const { model, parent, chunks, deps } = fixture();
	chunks.set('old', 'previous');
	deps.captureCrawledPageIds = async () => ['old'];
	deps.importDocuments = async (_host, _type, docs) => {
		assert.equal(chunks.get('old'), 'previous');
		chunks.set(docs[0].id, docs[0].claim);
		return [{ success: true }, { success: false }];
	};
	const pages = [{ url: 'https://example.com/a', title: 'A', text_content: 'a'.repeat(4000) }];
	await assert.rejects(publishCrawledPages(parent, { urlId: 'url', projectId: 'project', crawledAt: 1, pages }, deps), /import incomplete/);
	assert.deepEqual([...chunks.keys()], ['old']);
	const [row] = model.rows.values();
	row.retry_at = new Date(0);
	// Abandoned jobs saved by earlier releases may still carry displaced IDs.
	row.displaced_ids = ['old'];
	await cleanupCrawlPublications(deps);
	assert.deepEqual(row.displaced_ids, []);
	assert.deepEqual([...chunks.keys()], ['old']);
});

test('only committed publications retire exact IDs and completed cleanup jobs do not repeat', async () => {
	const { model, parent, chunks, deps } = fixture();
	const old = Array.from({ length: 501 }, (_, i) => 'previous-' + i);
	for (const id of old) chunks.set(id, 'old');
	deps.bulkIndexCrawledPages = async (_host, input) => {
		await input.beforeImport(old);
		assert.equal(chunks.size, old.length);
		chunks.set('new', input.claim);
		return { indexedCount: 1, attemptedCount: 1 };
	};
	const remove = deps.removeDocumentsByIds;
	const calls = [];
	deps.removeDocumentsByIds = async (host, type, ids) => {
		assert.ok([...model.rows.values()].every((row) => row.finished && !row.cleanup));
		calls.push(ids.length);
		if (calls.length === 2) throw new Error('offline');
		await remove(host, type, ids);
	};
	await publishCrawledPages(parent, {}, deps);
	assert.deepEqual(calls, [500, 1]);
	assert.equal(model.rows.size, 1);
	chunks.set('newer', 'another-claim');
	await cleanupCrawlPublications(deps);
	assert.deepEqual(calls, [500, 1]);
	for (const row of model.rows.values()) row.retry_at = new Date(0);
	await cleanupCrawlPublications(deps);
	await cleanupCrawlPublications(deps);
	assert.deepEqual(calls, [500, 1, 1]);
	assert.equal(model.rows.size, 0);
	assert.deepEqual([...chunks.keys()], ['new', 'newer']);
});

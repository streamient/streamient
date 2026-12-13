import { CrawlPublication } from '../model/crawl_publication.js';
import { publicationStore } from './helpers/crawl-publication.js';
let publicationMethods;
beforeProject(() => { const fake = publicationStore(); publicationMethods = {}; for (const key of ['create', 'updateOne', 'findOneAndUpdate', 'find', 'deleteOne']) { publicationMethods[key] = CrawlPublication[key]; CrawlPublication[key] = fake[key]; } });
afterProject(() => Object.assign(CrawlPublication, publicationMethods));
import { beforeEach as beforeProject, afterEach as afterProject } from 'node:test';
import { mockActiveProject } from './helpers/active-project.js';
let restoreProject;
beforeProject(() => { restoreProject = mockActiveProject(); });
afterProject(() => { restoreProject(); });
import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { createServer } from 'node:http';

import {
	buildCrawlStateBulkOps,
	buildCrawledPageIndexDocs,
	bulkIndexCrawledPages,
	crawlSite,
	getCrawlScope,
	getCrawlStepLimit,
	getCrawledPageDocumentId,
	isHtmlResponse,
	isUrlInCrawlScope,
	shouldSkipCrawledUrl,
} from '../modules/crawler.js';
import { Project } from '../model/project.js';

function makeUrlDoc(overrides = {}) {
	return {
		_id: '64f000000000000000000001',
		url: 'https://example.com',
		project: '64f000000000000000000002',
		owner: '64f000000000000000000003',
		host_id: 'host-1',
		crawl_partial: false,
		crawl_frontier: [],
		crawl_visited: [],
		...overrides,
	};
}

function makeHtml(title = 'Home', text = 'Body text') {
	return cheerio.load(`<html><head><title>${title}</title></head><body><main>${text}</main></body></html>`);
}

function makeHtmlResponse(statusCode = 200, contentType = 'text/html; charset=utf-8') {
	return { statusCode, headers: { 'content-type': contentType } };
}

function sameId(left, right) {
	return String(left) === String(right);
}

function matchesFilter(state, filter) {
	return Object.entries(filter).every(([key, value]) => {
		if (key === 'parent_url_id') return sameId(state[key], value);
		return state[key] === value;
	});
}

function makeCrawlStateModel(initialStates = [], { staleReads = false } = {}) {
	const store = initialStates.map((state) => ({ ...state }));
	const model = {
		store,
		deleted: false,
		deletedFilters: [],
		async deleteMany(filter) {
			model.deleted = true;
			model.deletedFilters.push(filter);
			let deletedCount = 0;
			for (let i = store.length - 1; i >= 0; i--) {
				if (matchesFilter(store[i], filter)) {
					store.splice(i, 1);
					deletedCount++;
				}
			}
			return { deletedCount };
		},
		countDocuments(filter) {
			const query = model.find(filter);
			query.then = function (resolve, reject) { return Promise.resolve(this._results().length).then(resolve, reject); };
			return query;
		},
		async updateMany(filter) { return { matchedCount: store.filter((state) => matchesFilter(state, filter)).length }; },
		findOneAndUpdate(filter) { return { lean: async () => store.find((state) => matchesFilter(state, filter)) || null }; },
		async distinct(field, filter) {
			throw new Error(`Unexpected distinct(${field}) call`);
		},
		find(filter) {
			const query = {
				_limit: null,
				_primary: false,
				read(preference) {
					this._primary = preference === 'primary';
					return this;
				},
				sort() {
					return this;
				},
				limit(limit) {
					this._limit = limit;
					return this;
				},
				select() {
					return this;
				},
				lean() {
					return this;
				},
				_results() {
					const visible = staleReads && !this._primary ? initialStates : store;
					const results = visible.filter((state) => matchesFilter(state, filter));
					return this._limit ? results.slice(0, this._limit) : results;
				},
				then(resolve, reject) {
					return Promise.resolve(this._results()).then(resolve, reject);
				},
				cursor() {
					const results = this._results();
					return (async function* iterateResults() {
						for (const state of results) yield state;
					})();
				},
			};
			return query;
		},
		async bulkWrite(ops) {
			for (const op of ops) {
				const { filter, update } = op.updateOne;
				let state = store.find((item) => matchesFilter(item, filter));
				if (!state) {
					state = { ...filter, ...(update.$setOnInsert || {}) };
					store.push(state);
				}
				if (update.$set) Object.assign(state, update.$set);
			}
			return { modifiedCount: ops.length };
		},
	};
	return model;
}

describe('crawler indexing and state', () => {
	it('starts and completes a new crawl when ordinary reads do not yet see the acknowledged queue writes', async () => {
		const stateModel = makeCrawlStateModel([], { staleReads: true });
		const updates = [];
		class FakeCrawler {
			constructor(options) { this.options = options; }
			async run(batch) {
				assert.deepEqual(batch, ['https://example.com']);
				await this.options.requestHandler({ request: { url: batch[0] }, response: makeHtmlResponse(), $: makeHtml(), enqueueLinks: async () => {} });
			}
		}
		const count = await crawlSite(makeUrlDoc(), {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async (filter, update) => updates.push(update.$set) },
			CheerioCrawler: FakeCrawler,
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async (host, data) => ({ indexedCount: data.pages.length, attemptedCount: data.pages.length }),
		});
		assert.equal(count, 1);
		assert.equal(updates.findLast((update) => update.crawl_visited_count !== undefined).crawl_visited_count, 1);
		assert.equal(updates.findLast((update) => update.crawl_visited_count !== undefined).crawl_frontier_count, 0);
		assert.equal(updates.findLast((update) => update.crawl_visited_count !== undefined).crawl_partial, false);
	});

	it('crawls each saved public URL independently', async () => {
		const indexed = [];
		class FakeCrawler {
			constructor(options) { this.options = options; }
			async run(batch) {
				const options = {};
				await this.options.preNavigationHooks[0]({ request: { url: batch[0] } }, options);
				assert.equal(typeof options.dnsLookup, 'function');
				assert.throws(() => options.hooks.beforeRedirect[0]({ url: 'http://127.0.0.1' }), /public HTTP/);
				await this.options.requestHandler({ request: { url: batch[0] }, response: makeHtmlResponse(), $: makeHtml(), enqueueLinks: async () => {} });
			}
		}
		for (const id of ['64f000000000000000000011', '64f000000000000000000012']) {
			assert.equal(await crawlSite(makeUrlDoc({ _id: id }), { CheerioCrawler: FakeCrawler, CrawlState: makeCrawlStateModel(), Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} }, ensureCollections: async () => {}, bulkIndexCrawledPages: async (_host, data) => { indexed.push(data); return { indexedCount: data.pages.length }; } }), 1);
		}
		assert.notEqual(indexed[0].urlId, indexed[1].urlId);
	});

	it('refuses loopback crawl before opening the local server', async () => {
		let requests = 0;
		const server = createServer((_req, res) => { requests++; res.end('private'); });
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const count = await crawlSite(makeUrlDoc({ url: `http://127.0.0.1:${server.address().port}/` }), { CrawlState: makeCrawlStateModel(), Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} }, ensureCollections: async () => {}, bulkIndexCrawledPages: async () => ({ indexedCount: 0 }) });
			assert.equal(count, 0);
			assert.equal(requests, 0);
		} finally { await new Promise((resolve) => server.close(resolve)); }
	});

	it('limits crawl scope to the saved URL and descendant paths', () => {
		const scope = getCrawlScope('https://example.com/docs/');

		assert.equal(isUrlInCrawlScope('https://example.com/docs', scope), true);
		assert.equal(isUrlInCrawlScope('https://example.com/docs/', scope), true);
		assert.equal(isUrlInCrawlScope('https://example.com/docs/intro', scope), true);
		assert.equal(isUrlInCrawlScope('https://example.com/docs?ref=nav', scope), true);
		assert.equal(isUrlInCrawlScope('https://example.com/docs-extra', scope), false);
		assert.equal(isUrlInCrawlScope('https://example.com/pricing', scope), false);
		assert.equal(isUrlInCrawlScope('https://hubspot.com/docs', scope), false);
	});

	it('uses 100 as the per-run crawl limit and disables Crawlee retries', async () => {
		assert.equal(getCrawlStepLimit({}), 100);

		const urlDoc = makeUrlDoc();
		const stateModel = makeCrawlStateModel();
		let crawlerOptions = null;
		const crawlerRuns = [];
		class FakeCrawler {
			constructor(options) {
				crawlerOptions = options;
			}
			async run(batch) {
				crawlerRuns.push(batch);
				for (const url of batch) {
					await crawlerOptions.requestHandler({
						request: { url, loadedUrl: url },
						response: makeHtmlResponse(),
						$: makeHtml(),
						enqueueLinks: async () => {},
					});
				}
			}
		}

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: FakeCrawler,
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
		});

		assert.equal(crawlerOptions.maxRequestsPerCrawl, 100);
		assert.equal(crawlerOptions.maxRequestRetries, 0);
		assert.deepEqual(crawlerRuns, [['https://example.com']]);
	});

	it('extracts normalized static HTML without script or style content', async () => {
		const urlDoc = makeUrlDoc();
		const stateModel = makeCrawlStateModel();
		let indexedPages = [];

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: cheerio.load('<html><head><title> Static title </title><style>.hidden { display: none; }</style><script>document.body.textContent = "Rendered later";</script></head><body><main> Alpha\n <span>beta</span><noscript>Fallback</noscript></main></body></html>'),
							enqueueLinks: async () => {},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async (hostId, input) => {
				indexedPages = input.pages;
				return { indexedCount: input.pages.length, attemptedCount: input.pages.length, chunkCount: input.pages.length };
			},
		});

		assert.deepEqual(indexedPages, [{ url: 'https://example.com', title: 'Static title', text_content: 'Alpha beta' }]);
	});

	it('builds overlapping Typesense chunks for long crawled page bodies', () => {
		const text = Array.from({ length: 6200 }, (_, i) => String(i % 10)).join('');
		const urlId = 'url-1';
		const pageUrl = 'https://example.com/docs';
		const docs = buildCrawledPageIndexDocs({
			urlId,
			projectId: 'project-1',
			crawledAt: 123,
			pages: [{ url: pageUrl, title: 'Docs', text_content: text }],
		});
		const sourceId = getCrawledPageDocumentId(urlId, pageUrl);

		assert.equal(docs.length, 3);
		assert.deepEqual(docs.map((doc) => doc.id), [sourceId, `${sourceId}_chunk_1`, `${sourceId}_chunk_2`]);
		assert.ok(docs.every((doc) => doc.source_id === sourceId));
		assert.ok(docs.every((doc) => doc.parent_url_id === urlId));
		assert.ok(docs.every((doc) => doc.project_id === 'project-1'));
		assert.equal(docs[0].text_content, text.substring(0, 3000));
		assert.equal(docs[1].text_content, text.substring(2800, 5800));
		assert.equal(docs[2].text_content, text.substring(5600, 8600));
	});

	it('bulk indexes crawled pages by source id instead of per-page writes', async () => {
		const snapshots = [];
		const importCalls = [];
		const result = await bulkIndexCrawledPages('host-1', {
			urlId: 'url-1',
			projectId: 'project-1',
			crawledAt: 123,
			beforeImport: async (ids) => snapshots.push(ids),
			pages: [
				{ url: 'https://example.com/a', title: 'A', text_content: 'alpha' },
				{ url: 'https://example.com/b', title: 'B', text_content: 'bravo' },
				{ url: 'https://example.com/c', title: 'C', text_content: 'charlie' },
			],
		}, {
			batchSize: 2,
			captureCrawledPageIds: async (_host, _parent, ids) => ids,
			removeDocumentsByIds: async () => assert.fail('Batch import must preserve the prior publication'),
			importDocuments: async (hostId, type, docs) => {
				importCalls.push({ hostId, type, docs });
				return docs.map(() => ({ success: true }));
			},
		});

		assert.equal(result.indexedCount, 3);
		assert.deepEqual(snapshots.map((ids) => ids.length), [2, 1]);
		assert.equal(importCalls.length, 2);
		assert.ok(importCalls.every((call) => call.type === 'pages'));
	});

	it('builds crawl-state bulk ops without parent crawl_frontier or crawl_visited arrays', () => {
		const urlDoc = makeUrlDoc();
		const queued = Array.from({ length: 3000 }, (_, i) => `https://example.com/page-${i}`);
		const ops = buildCrawlStateBulkOps(urlDoc, { queued });

		assert.equal(ops.length, 3000);
		assert.equal(ops[0].updateOne.filter.parent_url_id, urlDoc._id);
		assert.equal(ops[0].updateOne.update.$setOnInsert.status, 'queued');
		assert.equal(ops[0].updateOne.update.$setOnInsert.host_id, 'host-1');
		assert.equal(ops[0].updateOne.update.$setOnInsert.crawl_frontier, undefined);
		assert.equal(ops[0].updateOne.update.$setOnInsert.crawl_visited, undefined);
	});

	it('a rejected publication leaves the captured page queued for retry', async () => {
		const urlDoc = makeUrlDoc({ crawl_partial: true });
		const stateModel = makeCrawlStateModel([{ host_id: urlDoc.host_id, parent_url_id: urlDoc._id, normalized_url: 'https://example.com/start', url: 'https://example.com/start', status: 'queued' }]);
		class FakeCrawler {
			constructor(options) { this.options = options; }
			async run(batch) { for (const url of batch) await this.options.requestHandler({ request: { url, loadedUrl: url }, response: makeHtmlResponse(), $: makeHtml('Page'), enqueueLinks: async () => {} }); }
		}
		const result = await crawlSite(urlDoc, { CrawlState: stateModel, Url: { findOneAndUpdate: (query) => ({ lean: async () => query.$or ? null : {} }), updateOne: async () => {} }, CheerioCrawler: FakeCrawler, ensureCollections: async () => {}, bulkIndexCrawledPages: async () => { throw new Error('must not import'); } });
		assert.equal(result, 0);
		assert.equal(stateModel.store.find((row) => row.url === 'https://example.com/start').status, 'queued');
	});

	it('resumes partial crawls from queued crawl-state docs', async () => {
		const urlDoc = makeUrlDoc({ crawl_partial: true, crawl_frontier: ['https://legacy.example.com'] });
		const stateModel = makeCrawlStateModel([
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/start',
				url: 'https://example.com/start',
				status: 'queued',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/old',
				url: 'https://example.com/old',
				status: 'visited',
			},
		]);
		const urlUpdates = [];
		const crawlerRuns = [];
		class FakeCrawler {
			constructor(options) {
				this.options = options;
			}
			async run(batch) {
				crawlerRuns.push(batch);
				for (const url of batch) {
					await this.options.requestHandler({
						request: { url, loadedUrl: url },
						response: makeHtmlResponse(),
						$: makeHtml('Start'),
						enqueueLinks: async ({ transformRequestFunction }) => {
							transformRequestFunction({ url: 'https://example.com/next' });
							transformRequestFunction({ url: 'https://example.com/old' });
						},
					});
				}
			}
		}

		const indexed = await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }),
				updateOne: async (filter, update) => {
					urlUpdates.push({ filter, update });
				},
			},
			CheerioCrawler: FakeCrawler,
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			stepLimit: 10,
		});

		assert.equal(indexed, 1);
		assert.equal(stateModel.deleted, false);
		assert.deepEqual(crawlerRuns, [['https://example.com/start']]);
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/next' && state.status === 'queued'));
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/start' && state.status === 'visited'));
		assert.equal(urlUpdates.find((entry) => entry.update.$set.crawl_frontier).update.$set.crawl_frontier.length, 0);
		assert.equal(urlUpdates.find((entry) => entry.update.$set.crawl_frontier).update.$set.crawl_visited.length, 0);
		assert.equal(urlUpdates.find((entry) => entry.update.$set.crawl_frontier).update.$set.crawl_partial, true);
	});

	it('queues only discovered links under the saved URL path', async () => {
		const urlDoc = makeUrlDoc({ url: 'https://example.com/docs' });
		const stateModel = makeCrawlStateModel();
		const transformResults = [];

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: makeHtml('Docs'),
							enqueueLinks: async ({ transformRequestFunction }) => {
								transformResults.push(transformRequestFunction({ url: 'https://example.com/docs/intro' }));
								transformResults.push(transformRequestFunction({ url: 'https://example.com/docs?ref=nav' }));
								transformResults.push(transformRequestFunction({ url: 'https://example.com/docs-extra' }));
								transformResults.push(transformRequestFunction({ url: 'https://example.com/pricing' }));
								transformResults.push(transformRequestFunction({ url: 'https://hubspot.com/partners' }));
							},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			stepLimit: 10,
		});

		assert.equal(transformResults[0].url, 'https://example.com/docs/intro');
		assert.equal(transformResults[1].url, 'https://example.com/docs?ref=nav');
		assert.equal(transformResults[2], false);
		assert.equal(transformResults[3], false);
		assert.equal(transformResults[4], false);
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/docs/intro' && state.status === 'queued'));
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/docs?ref=nav' && state.status === 'queued'));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://example.com/pricing'));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://hubspot.com/partners'));
	});

	it('fails already queued URLs outside the saved URL path without crawling them', async () => {
		const urlDoc = makeUrlDoc({ url: 'https://example.com/docs', crawl_partial: true });
		const stateModel = makeCrawlStateModel([
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/docs',
				url: 'https://example.com/docs',
				status: 'queued',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/pricing',
				url: 'https://example.com/pricing',
				status: 'queued',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://hubspot.com/partners',
				url: 'https://hubspot.com/partners',
				status: 'queued',
			},
		]);
		const crawlerRuns = [];

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					crawlerRuns.push(batch);
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: makeHtml('Docs'),
							enqueueLinks: async () => {},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			stepLimit: 10,
		});

		assert.deepEqual(crawlerRuns, [['https://example.com/docs']]);
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/pricing' && state.status === 'failed' && state.failure_type === 'skipped'));
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://hubspot.com/partners' && state.status === 'failed' && state.failure_type === 'skipped'));
	});

	it('skips binary URLs and non-HTML responses without page chunks', async () => {
		assert.equal(shouldSkipCrawledUrl('https://example.com/file.pdf'), true);
		assert.equal(shouldSkipCrawledUrl('mailto:test@example.com'), true);
		assert.equal(isHtmlResponse({ headers: { 'content-type': 'application/pdf' } }), false);
		assert.equal(isHtmlResponse({ headers: { 'content-type': 'text/html' } }), true);

		const urlDoc = makeUrlDoc({ url: 'https://example.com/file.pdf' });
		const stateModel = makeCrawlStateModel();
		let indexedPages = null;
		const indexed = await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				async run() {
					throw new Error('Crawler should not run for skipped URL');
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async (hostId, input) => {
				indexedPages = input.pages;
				return { indexedCount: 0, attemptedCount: input.pages.length, chunkCount: 0 };
			},
			stepLimit: 10,
		});

		assert.equal(indexed, 0);
		assert.equal(indexedPages, null);
	});

	it('marks blocked responses failed without indexing page chunks', async () => {
		const urlDoc = makeUrlDoc({ url: 'https://example.com/private' });
		const stateModel = makeCrawlStateModel();
		let indexedPages = null;
		const indexed = await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(403, 'text/html'),
							$: makeHtml('Private', 'Should not be indexed'),
							enqueueLinks: async () => {},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async (hostId, input) => {
				indexedPages = input.pages;
				return { indexedCount: 0, attemptedCount: input.pages.length, chunkCount: 0 };
			},
			stepLimit: 10,
		});

		assert.equal(indexed, 0);
		assert.deepEqual(indexedPages, []);
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/private' && state.status === 'failed' && state.error === 'HTTP 403' && state.http_status === 403 && state.failure_type === 'denied'));
	});

	it('records HTTP crawler errors with status metadata', async () => {
		const urlDoc = makeUrlDoc({ url: 'https://example.com/unavailable' });
		const stateModel = makeCrawlStateModel();
		const indexed = await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						this.options.failedRequestHandler({
							request: { url },
							error: new Error('Response code 500 (Internal Server Error)'),
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async (hostId, input) => ({ indexedCount: 0, attemptedCount: input.pages.length, chunkCount: 0 }),
			stepLimit: 10,
		});

		assert.equal(indexed, 0);
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/unavailable' && state.status === 'failed' && state.http_status === 500 && state.failure_type === 'http'));
	});

	it('does not requeue terminal failed URLs discovered in later steps', async () => {
		const urlDoc = makeUrlDoc({ crawl_partial: true });
		const stateModel = makeCrawlStateModel([
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/start',
				url: 'https://example.com/start',
				status: 'queued',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/blocked',
				url: 'https://example.com/blocked',
				status: 'failed',
				error: 'HTTP 403',
				http_status: 403,
				failure_type: 'denied',
			},
		]);
		const transformResults = [];

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: makeHtml('Start'),
							enqueueLinks: async ({ transformRequestFunction }) => {
								transformResults.push(transformRequestFunction({ url: 'https://example.com/blocked' }));
								transformResults.push(transformRequestFunction({ url: 'https://example.com/next' }));
							},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			stepLimit: 10,
		});

		assert.equal(transformResults[0], false);
		assert.equal(transformResults[1].url, 'https://example.com/next');
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/blocked' && state.status === 'failed'));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://example.com/blocked' && state.status === 'queued'));
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/next' && state.status === 'queued'));
	});

	it('preserves failed states during scheduled recrawl resets', async () => {
		const urlDoc = makeUrlDoc({ crawl_partial: false });
		const stateModel = makeCrawlStateModel([
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/old-queued',
				url: 'https://example.com/old-queued',
				status: 'queued',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/old-visited',
				url: 'https://example.com/old-visited',
				status: 'visited',
			},
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/blocked',
				url: 'https://example.com/blocked',
				status: 'failed',
				error: 'HTTP 403',
				http_status: 403,
				failure_type: 'denied',
			},
		]);

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: makeHtml(),
							enqueueLinks: async () => {},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			stepLimit: 10,
		});

		assert.ok(stateModel.deletedFilters.some((filter) => filter.status === 'queued'));
		assert.ok(stateModel.deletedFilters.some((filter) => filter.status === 'visited'));
		assert.ok(!stateModel.deletedFilters.some((filter) => !filter.status));
		assert.ok(stateModel.store.some((state) => state.normalized_url === 'https://example.com/blocked' && state.status === 'failed'));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://example.com/old-queued'));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://example.com/old-visited'));
	});

	it('clears failed states on explicit manual reset', async () => {
		const urlDoc = makeUrlDoc({ crawl_partial: true });
		const stateModel = makeCrawlStateModel([
			{
				host_id: 'host-1',
				parent_url_id: urlDoc._id,
				normalized_url: 'https://example.com/blocked',
				url: 'https://example.com/blocked',
				status: 'failed',
				error: 'HTTP 403',
				http_status: 403,
				failure_type: 'denied',
			},
		]);

		await crawlSite(urlDoc, {
			CrawlState: stateModel,
			Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async () => {} },
			CheerioCrawler: class {
				constructor(options) {
					this.options = options;
				}
				async run(batch) {
					for (const url of batch) {
						await this.options.requestHandler({
							request: { url, loadedUrl: url },
							response: makeHtmlResponse(),
							$: makeHtml(),
							enqueueLinks: async () => {},
						});
					}
				}
			},
			ensureCollections: async () => {},
			bulkIndexCrawledPages: async () => ({ indexedCount: 1, attemptedCount: 1, chunkCount: 1 }),
			captureCrawledPageIds: async () => [],
			resetFailed: true,
			stepLimit: 10,
		});

		assert.ok(stateModel.deletedFilters.some((filter) => filter.host_id === 'host-1' && filter.parent_url_id === urlDoc._id && !filter.status));
		assert.ok(!stateModel.store.some((state) => state.normalized_url === 'https://example.com/blocked'));
		assert.ok(stateModel.store.some((state) => state.url === 'https://example.com' && state.status === 'visited'));
	});

	it('fences crawl publication so a deactivated project writes no captured state or summary', async () => {
		const urlDoc = makeUrlDoc();
		const stateModel = makeCrawlStateModel();
		const urlUpdates = [];
		const projectFindOneAndUpdate = Project.findOneAndUpdate;
		const projectUpdateOne = Project.updateOne;
		try {
			// Accept the lease acquisition but reject the in-transaction fence, as if
			// the project was deactivated after the lease was accepted.
			Project.findOneAndUpdate = (filter) => {
				const holdsLease = Object.keys(filter).some((key) => key.startsWith('active_work.'));
				return { select() { return this; }, read() { return this; }, lean: async () => (holdsLease ? null : { _id: filter._id }) };
			};
			Project.updateOne = async () => ({ matchedCount: 1, modifiedCount: 1 });
			class FakeCrawler {
				constructor(options) { this.options = options; }
				async run(batch) {
					await this.options.requestHandler({ request: { url: batch[0], loadedUrl: batch[0] }, response: makeHtmlResponse(), $: makeHtml(), enqueueLinks: async () => {} });
				}
			}
			await assert.rejects(
				crawlSite(urlDoc, {
					CrawlState: stateModel,
					Url: { findOneAndUpdate: () => ({ lean: async () => ({}) }), updateOne: async (filter, update) => urlUpdates.push(update.$set) },
					CheerioCrawler: FakeCrawler,
					ensureCollections: async () => {},
					bulkIndexCrawledPages: async () => ({ indexedCount: 0, attemptedCount: 0 }),
				}),
				(err) => err.code === 'project_not_found',
			);
			assert.equal(urlUpdates.length, 0);
		} finally {
			Project.findOneAndUpdate = projectFindOneAndUpdate;
			Project.updateOne = projectUpdateOne;
		}
	});
});

it('removes only the losing crawl publication if the URL is trashed during import', async () => {
	let active = true;
	let claim;
	const removed = [];
	class FakeCrawler {
		constructor(options) { this.options = options; }
		async run(batch) { await this.options.requestHandler({ request: { url: batch[0] }, response: makeHtmlResponse(), $: makeHtml(), enqueueLinks: async () => {} }); }
	}
	await assert.rejects(crawlSite(makeUrlDoc(), {
		CheerioCrawler: FakeCrawler, CrawlState: makeCrawlStateModel(), ensureCollections: async () => {},
		Url: { updateOne: async () => {}, findOneAndUpdate: (query) => ({ lean: async () => { assert.deepEqual(query.in_trash, { $ne: true }); return active ? {} : null; } }) },
		bulkIndexCrawledPages: async (_host, input) => { claim = input.claim; active = false; return { indexedCount: 1 }; },
		removeCrawledPages: async (...args) => removed.push(args),
	}), /lost ownership/);
	assert.ok(claim);
	assert.deepEqual(removed, [[makeUrlDoc().host_id, [String(makeUrlDoc()._id)], { claim }]]);
});

it('does not seed crawl state or publish pages for a trashed or purged URL', async () => {
	let writes = 0;
	assert.equal(await crawlSite(makeUrlDoc(), {
		Url: { findOneAndUpdate: () => ({ lean: async () => null }) },
		CrawlState: { bulkWrite: async () => { writes++; }, deleteMany: async () => { writes++; } },
		ensureCollections: async () => {},
		bulkIndexCrawledPages: async () => { throw new Error('Must not publish'); },
	}), 0);
	assert.equal(writes, 0);
});

it('stamps imported page chunks with the crawl claim for conditional cleanup', async () => {
	const docs = [];
	await bulkIndexCrawledPages('tenant', { urlId: 'url', projectId: 'project', claim: 'run-one', crawledAt: 10, pages: [{ url: 'https://example.com', title: 'Page', text_content: 'Body' }] }, {
		captureCrawledPageIds: async (_host, _parent, ids) => ids,
			removeDocumentsByIds: async () => {},
		importDocuments: async (_host, _type, rows) => { docs.push(...rows); return rows.map(() => ({ success: true })); },
	});
	assert.equal(docs.length, 1);
	assert.equal(docs[0].claim, 'run-one');
	assert.ok(docs[0].id.endsWith('_run-one'));
});

for (const outcome of ['success', 'status', 'network', 'outside']) it('resolves a redirected request and only its in-scope target on ' + outcome, async () => {
	const urlDoc = makeUrlDoc({ url: 'https://example.com/docs' });
	const target = outcome === 'outside' ? 'https://example.com/other' : urlDoc.url + '/start';
	const state = makeCrawlStateModel();
	const indexed = [];
	class FakeCrawler {
		constructor(options) { this.options = options; }
		async run([url]) {
			const request = { url, loadedUrl: target };
			if (outcome === 'network') return this.options.failedRequestHandler({ request, error: new Error('HTTP 500') });
			await this.options.requestHandler({ request, response: makeHtmlResponse(outcome === 'status' ? 404 : 200), $: makeHtml(), enqueueLinks: async () => {} });
		}
	}
	await crawlSite(urlDoc, {
		CheerioCrawler: FakeCrawler, CrawlState: state, ensureCollections: async () => {},
		Url: { updateOne: async () => {}, findOneAndUpdate: () => ({ lean: async () => ({}) }) },
		bulkIndexCrawledPages: async (_host, input) => {
			indexed.push(...input.pages.map((page) => page.url));
			return { indexedCount: indexed.length, attemptedCount: indexed.length };
		},
	});
	assert.deepEqual(state.store.map((row) => row.url), outcome === 'outside' ? [urlDoc.url] : [urlDoc.url, target]);
	assert.ok(state.store.every((row) => row.status === (outcome === 'success' ? 'visited' : 'failed')));
	assert.deepEqual(indexed, outcome === 'success' ? [target] : []);
});

for (const outcome of ['success', 'redirect', 'http', 'partial import', 'state write']) it('preserves prior chunks through a multi-step manual resync with ' + outcome, async () => {
	const parent = makeUrlDoc({ crawl_frontier: ['https://example.com/stale'], crawl_visited: ['https://example.com'] });
	const state = makeCrawlStateModel();
	const chunks = new Map([['old', 'previous'], ['obsolete', 'previous']]);
	const captures = [];
	let first = true;
	class FakeCrawler {
		constructor(options) { this.options = options; }
		async run([url]) {
			assert.equal(url, first ? parent.url : parent.url + '/next');
			const response = makeHtmlResponse(!first && outcome === 'http' ? 500 : 200);
			const loadedUrl = !first && outcome === 'redirect' ? parent.url : url;
			await this.options.requestHandler({ request: { url, loadedUrl }, response, $: makeHtml(), enqueueLinks: async ({ transformRequestFunction }) => {
				if (first) transformRequestFunction({ url: parent.url + '/next' });
			} });
		}
	}
	const deps = {
		CheerioCrawler: FakeCrawler, CrawlState: state, ensureCollections: async () => {}, stepLimit: 1,
		Url: {
			findOneAndUpdate: (query, update) => ({ lean: async () => {
				assert.equal(query.crawl_resync, parent.crawl_resync || null);
				Object.assign(parent, update.$set);
				return { ...parent };
			} }),
			updateOne: async (_query, update) => { Object.assign(parent, update.$set); },
		},
		importDocuments: async (_host, _type, docs) => {
			for (const doc of docs) chunks.set(doc.id, doc.claim);
			return docs.map(() => ({ success: first || outcome !== 'partial import' }));
		},
		captureCrawledPageIds: async (host, id, sources, { excludeClaimPrefix }) => {
			assert.equal(host, parent.host_id);
			assert.equal(id, parent._id);
			assert.equal(sources, undefined);
			captures.push(excludeClaimPrefix);
			return [...chunks].filter(([, claim]) => !claim.startsWith(excludeClaimPrefix)).map(([id]) => id);
		},
		removeDocumentsByIds: async (_host, _type, ids) => {
			assert.equal(parent.crawl_partial, false);
			for (const id of ids) chunks.delete(id);
		},
		removeCrawledPages: async (_host, _ids, { claim }) => { for (const [id, token] of chunks) if (claim === token) chunks.delete(id); },
	};
	assert.equal(await crawlSite({ ...parent }, { ...deps, resetFailed: true }), 1);
	assert.ok(parent.crawl_resync);
	const prefix = parent.crawl_resync + '_';
	assert.equal(parent.crawl_partial, true);
	assert.deepEqual(captures, []);
	assert.equal(chunks.size, 3);
	first = false;
	if (outcome === 'state write') state.bulkWrite = async () => { throw new Error('state write failed'); };
	const finish = crawlSite({ ...parent }, deps);
	if (outcome === 'state write') await assert.rejects(finish, /state write failed/);
	else if (outcome === 'partial import') await assert.rejects(finish, /import incomplete/);
	else await finish;
	if (outcome === 'success' || outcome === 'redirect') {
		assert.equal(parent.crawl_resync, null);
		assert.deepEqual(captures, [prefix]);
		assert.equal(chunks.size, outcome === 'redirect' ? 1 : 2);
		assert.ok([...chunks.values()].every((token) => token.startsWith(prefix)));
	} else {
		assert.equal(chunks.get('old'), 'previous');
		assert.equal(chunks.get('obsolete'), 'previous');
		assert.equal(chunks.size, 3);
	}
});

for (const manual of [false, true]) it('rejects a delayed worker across ' + (manual ? 'a complete manual resync' : 'an overlapping resync step'), async () => {
	const parent = makeUrlDoc({ crawl_resync: manual ? null : 'generation', crawl_step: 'step-one', crawl_partial: true, crawl_frontier_count: 1 });
	const state = makeCrawlStateModel([{ host_id: parent.host_id, parent_url_id: parent._id, url: parent.url, normalized_url: parent.url + '/', status: 'queued' }]);
	const paused = Promise.withResolvers();
	const resume = Promise.withResolvers();
	const imports = [];
	let pause = true;
	class FakeCrawler {
		constructor(options) { this.options = options; }
		async run([url]) {
			await this.options.requestHandler({ request: { url }, response: makeHtmlResponse(), $: makeHtml(), enqueueLinks: async ({ transformRequestFunction }) => {
				if (!manual) transformRequestFunction({ url: parent.url + '/next' });
			} });
			if (pause) {
				pause = false;
				paused.resolve();
				await resume.promise;
			}
		}
	}
	const deps = {
		CheerioCrawler: FakeCrawler, CrawlState: state, ensureCollections: async () => {},
		Url: {
			findOneAndUpdate: (query, update) => ({ lean: async () => {
				if (query.crawl_resync !== parent.crawl_resync || query.crawl_step !== parent.crawl_step) return null;
				Object.assign(parent, update.$set);
				return { ...parent };
			} }),
			updateOne: async (query, update) => { if (!query.crawl_claim || query.crawl_claim === parent.crawl_claim) Object.assign(parent, update.$set); },
		},
		importDocuments: async (_host, _type, docs) => {
			imports.push(...docs);
			return docs.map(() => ({ success: true }));
		},
	};
	deps.captureCrawledPageIds = async () => [];
	const late = crawlSite({ ...parent }, deps);
	await paused.promise;
	assert.equal(await crawlSite({ ...parent }, { ...deps, resetFailed: manual }), 1);
	assert.notEqual(parent.crawl_step, 'step-one');
	assert.equal(parent.crawl_resync, manual ? null : 'generation');
	assert.equal(parent.crawl_partial, !manual);
	resume.resolve();
	assert.equal(await late, 0);
	assert.equal(imports.length, 1);
});

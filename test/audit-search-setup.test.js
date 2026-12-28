import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import Typesense from 'typesense';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { CrawlPublication } from '../model/crawl_publication.js';
import { CrawlState } from '../model/crawl_state.js';

test('collection setup cache avoids tenant writes, retries failures, and isolates hosts', async (t) => {
	const original = Typesense.Client;
	const acquire = accountWork.acquire;
	let locks = 0;
	let requests = 0;
	let fail = true;
	const names = new Set();
	accountWork.acquire = async () => { locks++; return async () => {}; };
	Typesense.Client = class {
		collections(name) { return { retrieve: async () => { requests++; if (!name) return [...names].map((name) => ({ name })); if (fail) throw new Error('offline'); names.add(name); return { fields: [] }; }, update: async () => {} }; }
	};
	t.after(() => { Typesense.Client = original; accountWork.acquire = acquire; });
	const ts = await import(`../modules/typesense.js?setup-audit=${Date.now()}`);
	await assert.rejects(ts.ensureCollections('one'), /offline/);
	fail = false;
	await Promise.all([ts.ensureCollections('one'), ts.ensureCollections('one')]);
	const previous = { locks, requests };
	await ts.ensureCollections('one');
	assert.equal(locks, previous.locks);
	assert.equal(requests, previous.requests + 1);
	await ts.ensureCollections('two');
	assert.ok(locks > previous.locks);
});

test('cold setup shares one lock and drains a failed batch before retrying', async (t) => {
	const ts = await import(`../modules/typesense.js?setup-batch=${Date.now()}`);
	const pending = Promise.withResolvers();
	let active = 0;
	let peak = 0;
	let started = 0;
	let releases = 0;
	let fail = true;
	const acquire = t.mock.method(accountWork, 'acquire', async () => async () => {
		assert.equal(active, 0);
		releases++;
	});
	t.mock.method(ts.getTypesenseClient(), 'collections', (name) => ({
		async retrieve() {
			active++;
			started++;
			peak = Math.max(peak, active);
			try {
				await Promise.resolve();
				if (fail && name === ts.buildCollectionName('notes', 'cold')) throw new Error('schema failed');
				await pending.promise;
				return { fields: [] };
			} finally {
				active--;
			}
		},
		async update() {},
	}));
	const run = () => ts.ensureCollections('cold', { maxAge: 30000 });
	const requests = Promise.allSettled([run(), run()]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(peak, 3);
	assert.equal(releases, 0);
	pending.resolve();
	for (const result of await requests) assert.match(result.reason.message, /schema failed/);
	assert.equal(started, 3);
	assert.equal(releases, 1);
	fail = false;
	await Promise.all([run(), run()]);
	await run();
	assert.equal(started, 9);
	assert.equal(acquire.mock.callCount(), 2);
	assert.equal(releases, 2);
	assert.equal(peak, 3);
});

test('URL purge deletes crawled search pages and crawl state with tenant scope', async (t) => {
	const original = Typesense.Client;
	const remove = CrawlState.deleteMany;
	const calls = [];
	Typesense.Client = class { collections(name) { return { documents: () => ({ delete: async (params) => { calls.push({ name, params }); return {}; } }) }; } };
	CrawlState.deleteMany = async (filter) => { calls.push(filter); };
	t.after(() => { Typesense.Client = original; CrawlState.deleteMany = remove; });
	const ts = await import(`../modules/typesense.js?purge-audit=${Date.now()}`);
	await ts.removeDocumentsBySourceIds('tenant', 'urls', ['64f000000000000000000001']);
	assert.equal(calls[0].name, ts.buildCollectionName('pages', 'tenant'));
	assert.equal(calls[0].params.filter_by, 'parent_url_id:=[`64f000000000000000000001`]');
	assert.deepEqual(calls[1], { host_id: 'tenant', parent_url_id: { $in: ['64f000000000000000000001'] } });
	assert.equal(calls[2].name, ts.buildCollectionName('urls', 'tenant'));
});

test('scheduled crawling excludes trashed URLs', async (t) => {
	const { Url } = await import('../model/url.js');
	const original = Url.find;
	const findPublications = CrawlPublication.find;
	CrawlPublication.find = () => ({ lean: async () => [] });
	t.after(() => { CrawlPublication.find = findPublications; });
	let query;
	Url.find = (filter) => { query = filter; return { sort() { return this; }, lean: async () => [] }; };
	t.after(() => { Url.find = original; });
	const { reindexDue } = await import('../modules/crawler.js');
	assert.equal(await reindexDue(), 0);
	assert.deepEqual(query.in_trash, { $ne: true });
	assert.equal(query.crawl_enabled, true);
});

test('publishing a trashed URL deletes only pages captured before claiming', async (t) => {
	const original = Typesense.Client;
	const acquire = accountWork.acquire;
	const deletes = [];
	const pages = new Set(['old-page']);
	accountWork.acquire = async () => async () => {};
	Typesense.Client = class { collections(name) { return {
		retrieve: async () => ({ fields: [] }), update: async () => {},
		documents: () => ({
			export: async () => name === ts.buildCollectionName('pages', 'tenant') ? [...pages].map((id) => JSON.stringify({ id })).join('\n') : '',
			delete: async (params) => { deletes.push({ name, filter: params.filter_by }); if (params.filter_by === 'id:=[`old-page`]') pages.delete('old-page'); return {}; },
			import: async (docs) => docs.map(() => ({ success: true })),
		}),
	}; } };
	t.after(() => { Typesense.Client = original; accountWork.acquire = acquire; });
	const ts = await import(`../modules/typesense.js?trash-url-audit=${Date.now()}`);
	const model = { findOneAndUpdate: (_query, _update, options) => ({ select() { return this; }, lean: async () => { if (options.returnDocument === 'before') { pages.add('restored-new-page'); return {}; } return { _id: 'url' }; } }) };
	const result = await ts.publishClaimedDocuments('tenant', 'urls', model, [{ _id: 'url', in_trash: true, url: 'https://example.com', updatedAt: new Date() }]);
	assert.equal(result[0].success, true);
	assert.deepEqual([...pages], ['restored-new-page']);
	assert.ok(deletes.some((call) => call.name === ts.buildCollectionName('pages', 'tenant') && call.filter === 'id:=[`old-page`]'));
});

test('reindex queues records before schema repair and cannot cache a failed setup', async (t) => {
	let release;
	let started;
	const ready = new Promise((resolve) => { started = resolve; });
	let requests = 0;
	let drops = 0;
	let blocked = true;
	let failCreate = true;
	const writes = [];
	t.mock.method(getCache(), 'set', async () => {});
	const names = new Set();
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const original = Typesense.Client;
	Typesense.Client = class { collections(name) { return {
		retrieve: async () => { requests++; if (!name) return [...names].map((name) => ({ name })); if (failCreate && names.has(name)) throw { httpStatus: 404 }; names.add(name); if (blocked) { blocked = false; started(); await new Promise((resolve) => { release = resolve; }); } return { fields: [] }; },
		update: async () => {}, delete: async () => { drops++; },
		create: async () => { if (failCreate) throw new Error('rebuild offline'); },
	}; } };
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?rebuild-audit=${Date.now()}`);
	const first = ts.ensureCollections('host');
	await ready;
	const second = ts.ensureCollections('host');
	const model = { updateMany: async (...args) => { writes.push(args); return { matchedCount: 3 }; } };
	const rebuilding = ts.reindexHost('host', { Note: model, ObsidianFile: model });
	assert.equal(drops, 0);
	const during = ts.ensureCollections('host');
	const pending = Promise.allSettled([first, second, rebuilding, during]);
	release();
	for (const result of await pending) {
		assert.equal(result.status, 'rejected');
		assert.match(result.reason.message, /rebuild offline/);
	}
	assert.equal(drops, 0);
	assert.deepEqual(writes, [
		[{ host_id: 'host' }, { $set: { is_indexed: false } }, { timestamps: false }],
		[{ host_id: 'host', kind: { $ne: 'markdown' } }, { $set: { is_indexed: false } }, { timestamps: false }],
	]);
	const before = requests;
	failCreate = false;
	await Promise.all([ts.ensureCollections('host'), ts.ensureCollections('host')]);
	assert.ok(requests - before > 1);
	const after = requests;
	await ts.ensureCollections('host');
	assert.equal(requests, after + 1);
});

test('a warm process repairs collections destroyed by another process', async (t) => {
 const original = Typesense.Client;
 const names = new Set();
 let creates = 0;
 t.mock.method(accountWork, 'acquire', async () => async () => {});
 Typesense.Client = class { collections(name) { return {
  retrieve: async () => { if (!name) return [...names].map((name) => ({ name })); if (!names.has(name)) throw { httpStatus: 404 }; return { fields: [] }; },
  create: async (schema) => { names.add(schema.name); creates++; }, update: async () => {},
 }; } };
 t.after(() => { Typesense.Client = original; });
 const first = await import(`../modules/typesense.js?process-first=${Date.now()}`);
 const second = await import(`../modules/typesense.js?process-second=${Date.now()}`);
 await first.ensureCollections('host');
 await second.ensureCollections('host');
 const before = creates;
 names.clear();
 await first.ensureCollections('host');
 assert.equal(creates, before * 2);
 await second.ensureCollections('host');
 assert.equal(creates, before * 2);
});

test('warm validation and subsequent callers wait for a superseding rebuild', async (t) => {
 const original = Typesense.Client;
 const names = new Set();
 let releaseProbe, probeStarted, releaseRepair, repairStarted;
 const probing = new Promise((resolve) => { probeStarted = resolve; });
 const repairing = new Promise((resolve) => { repairStarted = resolve; });
 let blockProbe = false;
 let blockRepair = false;
 t.mock.method(accountWork, 'acquire', async () => async () => {});
 Typesense.Client = class { collections(name) { return {
  retrieve: async () => { if (!name) { if (blockProbe) { blockProbe = false; probeStarted(); await new Promise((resolve) => { releaseProbe = resolve; }); return []; } return [...names].map((name) => ({ name })); } names.add(name); return { fields: [] }; },
  update: async () => { if (blockRepair) { blockRepair = false; repairStarted(); await new Promise((resolve) => { releaseRepair = resolve; }); } },
  delete: async () => assert.fail('must preserve collections'),
  create: async (schema) => { names.add(schema.name); },
 }; } };
 t.after(() => { Typesense.Client = original; });
 const ts = await import(`../modules/typesense.js?warm-overlap=${Date.now()}`);
 await ts.ensureCollections('host');
 blockProbe = true;
 blockRepair = true;
 let settled = 0;
 const warm = ts.ensureCollections('host').then(() => { settled++; });
 await probing;
 const rebuild = ts.reindexHost('host', {});
 releaseProbe();
 await repairing;
 const next = ts.ensureCollections('host').then(() => { settled++; });
 await new Promise((resolve) => setImmediate(resolve));
 assert.equal(settled, 0);
 releaseRepair();
 await Promise.all([warm, next, rebuild]);
 assert.equal(settled, 2);
});

test('reindex updates schemas in place while keeping crawled pages and existing collections', async (t) => {
	const original = Typesense.Client;
	const queued = [];
	const collections = new Map();
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'set', async () => {});
	Typesense.Client = class {
		collections(name) {
			return {
				retrieve: async () => {
					if (!collections.has(name)) throw { httpStatus: 404 };
					return { fields: [] };
				},
				create: async (schema) => { collections.set(schema.name, []); },
				documents: () => ({ exportStream: async () => {
					assert.ok(!name.includes('_pages_'));
					return Readable.from([]);
				} }),
				update: async () => {},
				delete: async () => { collections.delete(name); },
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?preserve-pages=${Date.now()}`);
	for (const type of ['pages', 'notes', 'urls']) collections.set(ts.buildCollectionName(type, 'tenant'), [type]);
	const model = { updateMany: async (query) => { queued.push(query); return { matchedCount: 5, modifiedCount: 2 }; } };
	assert.deepEqual(await ts.reindexHost('tenant', { Note: model, Url: model }), { notes: { queued: 5 }, urls: { queued: 5 } });
	assert.deepEqual(queued, [{ host_id: 'tenant' }, { host_id: 'tenant' }]);
	for (const type of ['pages', 'notes', 'urls']) assert.deepEqual(collections.get(ts.buildCollectionName(type, 'tenant')), [type]);
	assert.ok(collections.has(ts.buildCollectionName('memory', 'tenant')));
});

test('one host failing setup or progress reporting cannot block the next host from indexing', async (t) => {
	const original = Typesense.Client;
	const imports = [];
	const counts = [];
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => ({ total_queued: 1 }));
	t.mock.method(getCache(), 'delete', async () => {});
	Typesense.Client = class {
		collections(name) {
			return {
				retrieve: async () => {
					if (name?.endsWith('_broken')) throw new Error('bad schema');
					return name ? { fields: [] } : [];
				},
				update: async () => {},
				documents: () => ({
					export: async () => '',
					import: async (docs) => { imports.push(name); return docs.map(() => ({ success: true })); },
				}),
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?host-isolation=${Date.now()}`);
	const model = {
		aggregate: async () => ['broken', 'count-error', 'healthy'].map((_id) => ({ _id })),
		find: ({ host_id }) => ({ sort() { return this; }, limit() { return this; }, lean: async () => [{ _id: host_id, host_id, title: 'title' }] }),
		findOneAndUpdate: () => ({ select() { return this; }, lean: async () => ({}) }),
		countDocuments: async ({ host_id }) => {
			counts.push(host_id);
			if (host_id === 'count-error') throw new Error('count unavailable');
			return 1;
		},
	};
	assert.equal(await ts.runStreamientIndexer({ Note: model }), 2);
	assert.deepEqual(imports, ['count-error', 'healthy'].map((host) => ts.buildCollectionName('notes', host)));
	assert.deepEqual([...new Set(counts)], ['count-error', 'healthy']);
});

test('scheduler batches legacy probes and conditional marks for 150 new records', async (t) => {
	const original = Typesense.Client;
	const names = new Set();
	const counts = { claims: 0, probes: 0, marks: 0, retrieves: 0 };
	const host_id = 'index-batch';
	const docs = Array.from({ length: 150 }, (_, i) => ({ _id: String(i).padStart(24, '0'), host_id, title: 'New note', updatedAt: new Date(i) }));
	const claims = new Map();
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => null);
	Typesense.Client = class {
		collections(name) {
			return {
				retrieve: async () => {
					counts.retrieves++;
					if (!name) return [...names].map((name) => ({ name }));
					names.add(name);
					return { fields: [] };
				},
				update: async () => {},
				documents: () => ({
					search: async () => { counts.probes++; return { hits: [] }; },
					export: async () => { counts.probes++; return ''; },
					import: async (entries) => entries.map(() => ({ success: true })),
				}),
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?batch-counts=${Date.now()}`);
	const model = {
		aggregate: async () => [{ _id: host_id }],
		find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => docs }),
		findOneAndUpdate: (filter, update, options) => ({
			select() { return this; },
			lean: async () => {
				if (options.returnDocument === 'before') {
					counts.claims++;
					claims.set(filter._id, (Array.isArray(update) ? update[0] : update).$set.index_claim);
				} else counts.marks++;
				return { index_claim: null };
			},
		}),
		updateMany: async (filter, update) => {
			counts.marks++;
			assert.equal(filter.host_id, host_id);
			assert.deepEqual(filter.$or, docs.map((doc) => ({ _id: doc._id, updatedAt: doc.updatedAt, 'health.issue': null, 'health.role': null, 'health.version': null, index_claim: claims.get(doc._id) })));
			assert.deepEqual(update, { $set: { is_indexed: true }, $unset: { index_cleanup_claims: 1 } });
			return { matchedCount: filter.$or.length };
		},
	};
	assert.equal(await ts.runStreamientIndexer({ Note: model }), 150);
	assert.deepEqual(counts, { claims: 150, probes: 2, marks: 1, retrieves: 6 });
});

test('partial bulk marks recheck each claim and clean only the losing worker’s chunks', async (t) => {
	const original = Typesense.Client;
	const hostId = 'index-partial-batch';
	const docs = [{ _id: 'keep', title: 'Keep', updatedAt: new Date(1) }, { _id: 'racing', title: 'Racing', updatedAt: new Date(2) }];
	const chunks = new Map();
	const marks = [];
	const claims = new Map();
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	Typesense.Client = class {
		collections() {
			return {
				retrieve: async () => ({ fields: [] }),
				update: async () => {},
				documents: () => ({
					export: async () => '',
					import: async (entries) => entries.map((entry) => { chunks.set(entry.claim, entry); return { success: true }; }),
					delete: async ({ filter_by }) => {
						assert.match(filter_by, /source_id:=\[`racing`\]/);
						assert.match(filter_by, new RegExp(claims.get('racing')));
						chunks.delete(claims.get('racing'));
						return { num_deleted: 0 };
					},
				}),
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?batch-partial=${Date.now()}`);
	const model = {
		findOneAndUpdate: (filter, update, options) => ({
			select() { return this; },
			lean: async () => {
				if (options.returnDocument === 'before') {
					claims.set(filter._id, update[0].$set.index_claim);
					return {};
				}
				assert.equal(filter.index_claim, claims.get(filter._id));
				if (update.$set.is_indexed) marks.push(filter._id);
				return filter._id === 'keep' ? { _id: filter._id } : null;
			},
		}),
		updateMany: async ({ $or }) => {
			assert.equal($or.length, 2);
			chunks.set('concurrent-claim', { source_id: 'racing', claim: 'concurrent-claim', title: 'Newer version' });
			return { matchedCount: 1 };
		},
	};
	assert.deepEqual(await ts.publishClaimedDocuments(hostId, 'notes', model, docs), [
		{ id: 'keep', success: true, error: null },
		{ id: 'racing', success: false, error: 'stale' },
	]);
	assert.deepEqual(marks, ['keep', 'racing']);
	assert.deepEqual([...chunks.keys()], [claims.get('keep'), 'concurrent-claim']);
});

test('reindex streams orphan and displaced claims in bounded batches without deleting an in-flight publication', async (t) => {
	const original = Typesense.Client;
	const deleted = [];
	const batches = [];
	const names = new Set();
	const [live, orphan, racing, legacy] = [1, 2, 3, 4].map((i) => String(i).padStart(24, '0'));
	const chunks = [
		{ id: live + '_new', source_id: live, claim: 'new' },
		{ id: live + '_old', source_id: live, claim: 'old' },
		{ id: racing + '_fresh', source_id: racing, claim: 'fresh' },
		{ id: legacy + '_chunk_1' },
		...Array.from({ length: 150 }, (_, i) => ({ id: orphan + '_gone_chunk_' + i, source_id: orphan, claim: 'gone' })),
	];
	const text = chunks.map((chunk) => JSON.stringify(chunk)).join('\n');
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'set', async () => {});
	Typesense.Client = class {
		collections(name) {
			return {
				retrieve: async () => {
					if (!name) return [...names].map((name) => ({ name }));
					names.add(name);
					return { fields: [] };
				},
				update: async () => {},
				documents: () => ({
					exportStream: async (params) => {
						assert.equal(name, ts.buildCollectionName('notes', 'tenant'));
						assert.equal(params.include_fields, 'id,source_id,claim');
						await ts.ensureCollections('tenant'); // The cleanup must not block live search.
						return Readable.from([text.slice(0, 31), text.slice(31)]);
					},
					delete: async ({ filter_by }) => {
						assert.match(filter_by, /^id:=\[/);
						const ids = filter_by.slice(5, -1).split(',').map((quoted) => quoted.slice(1, -1));
						assert.ok(ids.length <= 75);
						deleted.push(...ids);
					},
				}),
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?prune-host=${Date.now()}`);
	const model = {
		updateMany: async () => ({ matchedCount: 3 }),
		find: (filter) => ({ select() { return this; }, lean: async () => {
			assert.equal(filter.host_id, 'tenant');
			batches.push(filter._id.$in);
			return [{ _id: live, index_claim: 'new' }, { _id: legacy }];
		} }),
		findOneAndUpdate: ({ _id, host_id }, update, options) => ({ select() { return this; }, lean: async () => {
			assert.equal(host_id, 'tenant');
			assert.deepEqual(update, { $set: { is_indexed: false } });
			assert.equal(options.timestamps, false);
			if (_id === live) return { index_claim: 'new' };
			if (_id === racing) return { index_claim: 'fresh' };
			assert.equal(_id, orphan);
			return null;
		} }),
	};
	await ts.reindexHost('tenant', { Note: model });
	assert.equal(batches.length, 3);
	assert.deepEqual(deleted, chunks.filter((chunk) => ['old', 'gone'].includes(chunk.claim)).map((chunk) => chunk.id));
});

test('reindex fails closed on a broken metadata stream and the queued source remains recoverable', async (t) => {
	const original = Typesense.Client;
	let queued = false;
	let deletes = 0;
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'set', async () => {});
	Typesense.Client = class {
		collections() {
			return {
				retrieve: async () => ({ fields: [] }),
				update: async () => {},
				documents: () => ({
					exportStream: async () => Readable.from((async function* () {
						yield '{"id":"incomplete"';
						throw new Error('stream interrupted');
					})()),
					delete: async () => { deletes++; },
				}),
			};
		}
	};
	t.after(() => { Typesense.Client = original; });
	const ts = await import(`../modules/typesense.js?broken-prune=${Date.now()}`);
	const model = { updateMany: async () => { queued = true; return { matchedCount: 1 }; } };
	await assert.rejects(ts.reindexHost('tenant', { Note: model }), /stream interrupted/);
	assert.equal(queued, true);
	assert.equal(deletes, 0);
});

test('large purge limits filters, retains claim scope and propagates a failed batch', async (t) => {
	const ts = await import('../modules/typesense.js?bounded-purge');
	const calls = [];
	const states = [];
	const ids = Array.from({ length: 151 }, (_, i) => String(i).padStart(24, '0'));
	t.mock.method(CrawlState, 'deleteMany', async (query) => states.push(query.parent_url_id.$in));
	t.mock.method(ts.getTypesenseClient(), 'collections', (name) => ({ documents: () => ({
		delete: async ({ filter_by }) => {
			calls.push([name, filter_by]);
			return { num_deleted: 0 };
		},
	}) }));
	await ts.removeDocumentsBySourceIds('tenant', 'urls', [...ids, ids[0]]);
	assert.deepEqual(states.map((batch) => batch.length), [75, 75, 1]);
	assert.deepEqual(states.flat(), ids);
	for (const [type, field] of [['urls', 'source_id'], ['pages', 'parent_url_id']]) {
		const filters = calls.filter(([name]) => name === ts.buildCollectionName(type, 'tenant')).map(([, filter]) => filter);
		assert.deepEqual(filters, states.map((batch) => field + ':=[' + batch.map((id) => '`' + id + '`').join(',') + ']'));
	}
	calls.length = 0;
	await ts.removeDocumentsBySourceIds('tenant', 'urls', ids, { claim: 'old' });
	assert.equal(calls.length, 3);
	assert.ok(calls.every(([, filter]) => filter.endsWith(' && claim:=`old`')));
	assert.equal(states.length, 3);
	t.mock.method(CrawlState, 'deleteMany', async (query) => {
		if (query.parent_url_id.$in[0] === ids[75]) throw new Error('state cleanup failed');
	});
	await assert.rejects(ts.bulkRemoveDocuments('tenant', 'urls', ids), /state cleanup failed/);
});

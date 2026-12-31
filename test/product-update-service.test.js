import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from '../model/mongoose.js';
import { backfillProductUpdatesSeenAt, getModalProductUpdates, getProductUpdateStatus, listProductUpdates, markProductUpdatesSeen, syncProductUpdates, _private } from '../services/product_update_service.js';
import { runProductUpdateSync } from '../modules/scheduler.js';

function queryResult(result, capture = {}) {
	const query = {
		sort(value) { capture.sort = value; return query; },
		limit(value) { capture.limit = value; return query; },
		select(value) { capture.select = value; return query; },
		lean() { return Promise.resolve(result); },
	};
	return query;
}

test('syncs every Ghost product post and maps #modal safely', async () => {
	let requestedUrl;
	let bulkOperations;
	let staleQuery;
	const productUpdateModel = {
		bulkWrite: async (operations) => { bulkOperations = operations; return { upsertedCount: 2 }; },
		updateMany: async (query) => { staleQuery = query; return { modifiedCount: 1 }; },
	};
	const fetchImpl = async (url) => {
		requestedUrl = url;
		return {
			ok: true,
			json: async () => ({
				posts: [
					{ id: 'ghost-1', title: 'Modal update', slug: 'modal-update', excerpt: '<strong>Safe copy</strong>', feature_image: 'https://cdn.example.com/image.jpg', published_at: '2026-08-30T12:00:00.000Z', tags: [{ name: '#modal', slug: 'hash-modal' }] },
					{ id: 'ghost-2', title: 'Regular update', slug: 'regular-update', custom_excerpt: 'Regular copy', feature_image: 'javascript:alert(1)', published_at: '2026-08-29T12:00:00.000Z', tags: [{ name: 'product', slug: 'product' }] },
				],
				meta: { pagination: { pages: 1 } },
			}),
		};
	};

	const result = await syncProductUpdates({ fetchImpl, productUpdateModel, config: { contentApiKey: 'content-key', ghostBaseUrl: 'https://streamient.com' } });
	assert.equal(requestedUrl.searchParams.get('filter'), 'tag:product');
	assert.equal(requestedUrl.searchParams.get('include'), 'tags');
	assert.equal(bulkOperations.length, 2);
	assert.equal(bulkOperations[0].updateOne.update.$set.show_modal, true);
	assert.equal(bulkOperations[0].updateOne.update.$set.excerpt, 'Safe copy');
	assert.equal(bulkOperations[0].updateOne.update.$set.link, 'https://streamient.com/blog/modal-update/');
	assert.equal(bulkOperations[1].updateOne.update.$set.feature_image, '');
	assert.deepEqual(staleQuery, { active: true, ghost_id: { $nin: ['ghost-1', 'ghost-2'] } });
	assert.deepEqual(result, { enabled: true, fetched: 2, upserted: 2, deactivated: 1 });
});

test('does not change stored updates when Ghost fails', async () => {
	let wrote = false;
	const productUpdateModel = { bulkWrite: async () => { wrote = true; }, updateMany: async () => { wrote = true; } };
	await assert.rejects(syncProductUpdates({ fetchImpl: async () => ({ ok: false, status: 503 }), productUpdateModel, config: { contentApiKey: 'content-key', ghostBaseUrl: 'https://streamient.com' } }), /503/);
	assert.equal(wrote, false);
});

test('follows Ghost pagination before reconciling stored posts', async () => {
	const requestedPages = [];
	let operationCount = 0;
	const fetchImpl = async (url) => {
		const page = Number(url.searchParams.get('page'));
		requestedPages.push(page);
		return { ok: true, json: async () => ({ posts: [{ id: `ghost-${page}`, title: `Update ${page}`, slug: `update-${page}`, excerpt: '', published_at: `2026-08-${31 - page}T12:00:00.000Z`, tags: [{ name: 'product' }] }], meta: { pagination: { page, limit: 1, pages: 2, total: 2, next: page === 1 ? 2 : null, prev: page === 1 ? null : 1 } } }) };
	};
	const productUpdateModel = { bulkWrite: async (operations) => { operationCount = operations.length; return {}; }, updateMany: async () => ({}) };
	await syncProductUpdates({ fetchImpl, productUpdateModel, config: { contentApiKey: 'content-key', ghostBaseUrl: 'https://streamient.com' } });
	assert.deepEqual(requestedPages, [1, 2]);
	assert.equal(operationCount, 2);
});

function ghostPost(id) {
	return { id, title: 'Update', slug: id, published_at: '2026-08-31T12:00:00.000Z' };
}

function ghostSync(pages, productUpdateModel, requestedPages = []) {
	return syncProductUpdates({
		fetchImpl: async (url) => {
			const page = Number(url.searchParams.get('page'));
			requestedPages.push(page);
			assert.ok(page <= pages.length, `unexpected request for page ${page}`);
			return { ok: true, json: async () => pages[page - 1] };
		},
		productUpdateModel,
		config: { contentApiKey: 'content-key', ghostBaseUrl: 'https://streamient.com' },
	});
}

const assertNoProductUpdateWrites = {
	bulkWrite: async () => assert.fail('incomplete feed upserted updates'),
	updateMany: async () => assert.fail('incomplete feed deactivated updates'),
};

test('invalid Ghost posts abort before writing any announcements', async () => {
	for (const invalid of [null, { ...ghostPost('bad-date'), published_at: 'invalid' }, ghostPost({ nested: 'id' })]) {
		await assert.rejects(ghostSync([{ posts: [ghostPost('valid'), invalid] }], assertNoProductUpdateWrites), /invalid post on page 1/);
	}
});

test('incomplete or inconsistent Ghost pagination never reconciles announcements', async () => {
	const first = { posts: [ghostPost('first')], meta: { pagination: { page: 1, pages: 2, limit: 1, total: 2 } } };
	const second = (pagination, posts = [ghostPost('second')]) => ({ posts, meta: { pagination } });
	for (const response of [
		second({ page: 2, pages: 2, limit: 1, total: 2 }, []),
		second({ page: 1, pages: 2, limit: 1, total: 2 }),
		second({ page: 2, pages: 3, limit: 1, total: 3 }),
		second({ page: 2, pages: 2, limit: 1, total: 2, next: 2 }),
		{ posts: [ghostPost('second')] },
	]) {
		await assert.rejects(ghostSync([first, response], assertNoProductUpdateWrites), /pagination on page 2/);
	}
	for (const meta of ['invalid', { pagination: null }, { pagination: { pages: 2, total: 200 } }]) {
		await assert.rejects(ghostSync([{ posts: [], meta }], assertNoProductUpdateWrites), /pagination on page 1/);
	}
});

test('a valid empty Ghost feed deactivates stored announcements', async () => {
	let deactivated = 0;
	const model = {
		bulkWrite: async () => assert.fail('empty feed attempted an upsert'),
		updateMany: async (filter, update) => {
			assert.deepEqual(filter, { active: true });
			assert.deepEqual(update, { $set: { active: false, show_modal: false } });
			return { modifiedCount: ++deactivated };
		},
	};
	for (const payload of [{ posts: [] }, { posts: [], meta: { pagination: { page: 1, pages: 0, limit: 100, total: 0, next: null, prev: null } } }]) {
		const result = await ghostSync([payload], model);
		assert.deepEqual(result, { enabled: true, fetched: 0, upserted: 0, deactivated });
	}
});

test('metadata-free feeds continue only while full pages add new posts', async () => {
	const full = { posts: Array.from({ length: 100 }, (_, index) => ghostPost(`page-1-${index}`)) };
	const requestedPages = [];
	await assert.rejects(ghostSync([full, full], assertNoProductUpdateWrites, requestedPages), /duplicate post on page 2/);
	assert.deepEqual(requestedPages, [1, 2]);

	let count;
	const model = { bulkWrite: async (operations) => { count = operations.length; }, updateMany: async () => ({}) };
	const result = await ghostSync([full, { posts: [ghostPost('page-2-0')] }], model);
	assert.equal(count, 101);
	assert.equal(result.fetched, 101);
});

test('returns a stable cursor page using lean queries', async () => {
	const capture = {};
	const updates = Array.from({ length: 8 }, (_, index) => ({ _id: new mongoose.Types.ObjectId(), published_at: new Date(2026, 7, 30 - index) }));
	const productUpdateModel = { find: (query) => { capture.query = query; return queryResult(updates, capture); } };
	const page = await listProductUpdates({ productUpdateModel, limit: 7 });
	assert.deepEqual(capture.query, { active: true });
	assert.deepEqual(capture.sort, { published_at: -1, _id: -1 });
	assert.equal(capture.limit, 8);
	assert.equal(page.updates.length, 7);
	assert.ok(_private.decodeCursor(page.next_cursor));
	assert.equal(page.latest_update_id, updates[0]._id.toString());
});

test('counts unseen updates and returns modal posts newer than the user marker', async () => {
	const seenAt = new Date('2026-08-20T00:00:00.000Z');
	const userModel = { findById: () => queryResult({ product_updates_seen_at: seenAt }) };
	const capturedCounts = [];
	const modalUpdates = Array.from({ length: 10 }, (_value, index) => ({ _id: new mongoose.Types.ObjectId(), published_at: new Date(Date.UTC(2026, 7, 30 - index)) }));
	const modalQuery = {};
	const throughUpdate = { _id: new mongoose.Types.ObjectId(), published_at: new Date('2026-08-31T00:00:00.000Z') };
	const productUpdateModel = {
		countDocuments: async (query) => { capturedCounts.push(query); return query.show_modal ? 15 : 20; },
		find: (query) => { modalQuery.filter = query; return queryResult(modalUpdates, modalQuery); },
		findOne: () => queryResult(throughUpdate),
	};
	assert.deepEqual(await getProductUpdateStatus('user-1', { productUpdateModel, userModel }), { new_count: 20, has_modal: true });
	const modal = await getModalProductUpdates('user-1', { productUpdateModel, userModel });
	assert.equal(capturedCounts[0].published_at.$gt, seenAt);
	assert.equal(capturedCounts[1].show_modal, true);
	assert.deepEqual(capturedCounts[2], { active: true, show_modal: true, published_at: { $gt: seenAt } });
	assert.deepEqual(modalQuery.filter, capturedCounts[2]);
	assert.deepEqual(modalQuery.sort, { published_at: -1, _id: -1 });
	assert.equal(modalQuery.limit, 10);
	assert.equal(modal.updates.length, 10);
	assert.equal(modal.modal_count, 15);
	assert.equal(modal.through_update_id, throughUpdate._id.toString());
});

test('marks seen state monotonically and backfills only missing users', async () => {
	const updateId = new mongoose.Types.ObjectId();
	const publishedAt = new Date('2026-08-31T00:00:00.000Z');
	let userWrite;
	const productUpdateModel = { findOne: () => queryResult({ _id: updateId, published_at: publishedAt }) };
	const userModel = {
		updateOne: async (query, update) => { userWrite = { query, update }; },
		updateMany: async (query, update, options) => { userWrite = { query, update, options }; return { modifiedCount: 4 }; },
	};
	await markProductUpdatesSeen('user-1', updateId.toString(), { productUpdateModel, userModel });
	assert.deepEqual(userWrite, { query: { _id: 'user-1' }, update: { $max: { product_updates_seen_at: publishedAt } } });
	const now = new Date('2026-08-31T12:00:00.000Z');
	assert.deepEqual(await backfillProductUpdatesSeenAt({ userModel, now }), { migrated: 4 });
	assert.deepEqual(userWrite.query, { $or: [{ product_updates_seen_at: { $exists: false } }, { product_updates_seen_at: null }] });
	assert.deepEqual(userWrite.update, { $set: { product_updates_seen_at: now } });
	assert.deepEqual(userWrite.options, { timestamps: false });
});

test('scheduler sync delegates once and reports disabled configuration', async () => {
	let calls = 0;
	const result = await runProductUpdateSync(async () => { calls += 1; return { enabled: false, fetched: 0, upserted: 0, deactivated: 0 }; });
	assert.equal(calls, 1);
	assert.deepEqual(result, { enabled: false, fetched: 0, upserted: 0, deactivated: 0 });
});

import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Typesense from 'typesense';
import { getCache } from '../modules/cache.js';

describe('Typesense import handling', () => {
	it('keeps a record queued when its project changes during import, then indexes the new version', async (t) => {
		const record = { _id: '507f1f77bcf86cd799439011', host_id: 'index-race', project: 'source', title: 'Moved note', text_content: 'Content', tags: [], exists: true, updatedAt: new Date('2026-09-17T00:00:00Z'), is_indexed: false, index_claim: null };
		const importedProjects = [];
		t.mock.method(getCache(), 'get', async () => null);
		const originalClient = Typesense.Client;
		t.after(() => { Typesense.Client = originalClient; });
		Typesense.Client = class {
			collections(name) {
				return { retrieve: async () => name ? { fields: [] } : [], update: async () => ({}), documents: () => ({ export: async () => '', delete: async () => ({ num_deleted: 1 }), import: async (docs) => {
					importedProjects.push(docs[0].project_id);
					if (importedProjects.length === 1) {
						record.project = 'destination';
						record.updatedAt = new Date('2026-09-17T00:01:00Z');
					}
					return docs.map(() => ({ success: true }));
				} }) };
			}
		};
		const Model = {
			aggregate: async () => (record.exists && record.is_indexed !== true ? [{ _id: record.host_id }] : []),
			find() {
				const query = { sort: () => query, limit: () => query, lean: async () => [{ ...record }] };
				return query;
			},
			findOneAndUpdate(filter, update, options) {
				return {
					select() { return this; },
					lean: async () => {
						const set = (Array.isArray(update) ? update[0] : update)?.$set || {};
						const isClaim = 'index_claim' in set;
						const isMark = set.is_indexed === true;
						const isRequeue = set.is_indexed === false;
						const versionMatches = filter.updatedAt ? record.updatedAt && filter.updatedAt.getTime() === record.updatedAt.getTime() : true;
						const claimMatches = filter.index_claim !== undefined ? filter.index_claim === record.index_claim : true;
						const matches = record.exists && filter.host_id === record.host_id && String(filter._id) === record._id && versionMatches && claimMatches;
						if (isClaim) {
							if (!matches) return null;
							const before = { _id: record._id, index_claim: record.index_claim, index_cleanup_claims: record.index_cleanup_claims };
							if (set.index_cleanup_claims) record.index_cleanup_claims = [...new Set([...(record.index_cleanup_claims || []), record.index_claim || null])];
							if (set.is_indexed === false) record.is_indexed = false;
							record.index_claim = set.index_claim;
							return options?.returnDocument === 'before' ? before : { _id: record._id, index_claim: record.index_claim, index_cleanup_claims: record.index_cleanup_claims };
						}
						if (isMark) { if (!matches) return null; record.is_indexed = true; if (update.$unset?.index_cleanup_claims) delete record.index_cleanup_claims; return { _id: record._id }; }
						if (isRequeue) { if (!matches) return null; record.is_indexed = false; return { _id: record._id }; }
						return null;
					},
				};
			},
		};
		const { runStreamientIndexer } = await import(`../modules/typesense.js?move-during-import=${Date.now()}`);
		assert.equal(await runStreamientIndexer({ Note: Model }), 0);
		assert.equal(record.is_indexed, false);
		assert.equal(await runStreamientIndexer({ Note: Model }), 1);
		assert.equal(record.is_indexed, true);
		assert.deepEqual(importedProjects, ['source', 'destination']);
	});
	it('returns per-document failures when a whole import request fails', async () => {
		const originalClient = Typesense.Client;
		Typesense.Client = class FakeTypesenseClient {
			collections(name) {
				return {
					documents: () => ({
						import: async () => {
							throw new Error('Typesense unavailable');
						},
					}),
				};
			}
		};

		try {
			const typesense = await import(`../modules/typesense.js?import-failure-test=${Date.now()}`);
			const results = await typesense.importDocuments('host-1', 'emails', [
				{ id: 'email-1' },
				{ id: 'email-2' },
			]);

			assert.equal(results.length, 2);
			assert.deepEqual(results.map((result) => result.success), [false, false]);
			assert.ok(results.every((result) => result.error === 'Typesense unavailable'));
		} finally {
			Typesense.Client = originalClient;
		}
	});

	it('preserves Typesense per-document import results from partial failures', async () => {
		const originalClient = Typesense.Client;
		Typesense.Client = class FakeTypesenseClient {
			collections(name) {
				return {
					documents: () => ({
						import: async () => {
							const err = new Error('partial import failure');
							err.importResults = [
								{ success: true },
								{ success: false, error: 'Bad field value' },
							];
							throw err;
						},
					}),
				};
			}
		};

		try {
			const typesense = await import(`../modules/typesense.js?partial-import-test=${Date.now()}`);
			const results = await typesense.importDocuments('host-1', 'emails', [
				{ id: 'email-1' },
				{ id: 'email-2' },
			]);

			assert.deepEqual(results, [
				{ success: true },
				{ success: false, error: 'Bad field value' },
			]);
		} finally {
			Typesense.Client = originalClient;
		}
	});
});

it('limits exact deletion and page export filters by encoded size and count and totals deleted chunks', async (t) => {
	const ts = await import('../modules/typesense.js?exact-id-limits');
	const deletes = [];
	const exports = [];
	t.mock.method(ts.getTypesenseClient(), 'collections', () => ({ documents: () => ({
		delete: async ({ filter_by, batch_size }) => {
			assert.equal(batch_size, 12);
			deletes.push(filter_by);
			return { num_deleted: filter_by.split(',').length };
		},
		export: async ({ filter_by }) => { exports.push(filter_by); return ''; },
	}) }));
	const ids = Array.from({ length: 151 }, (_, index) => 'id-' + index);
	ids.push(...Array.from({ length: 15 }, (_, index) => 'ü '.repeat(130) + index));
	assert.equal(await ts.removeDocumentsByIds('tenant', 'pages', []), null);
	const result = await ts.removeDocumentsByIds('tenant', 'pages', [...ids, ids[0]], { batch_size: 12 });
	assert.equal(result.num_deleted, ids.length);
	await ts.captureCrawledPageIds('tenant', 'parent', ids);
	for (const filters of [deletes, exports]) {
		assert.ok(filters.length > 3);
		assert.equal(filters[0].split(',').length, 75);
		assert.ok(filters.every((filter) => encodeURIComponent(filter).length <= 7000));
		assert.deepEqual(filters.flatMap((filter) => filter.split('[')[1].slice(0, -1).split(',').map((id) => id.slice(1, -1))), ids);
	}
	deletes.length = 0;
	await ts.removeDocumentsByIds('tenant', 'pages', ['x'.repeat(6980)], { batch_size: 12 });
	assert.equal(deletes.length, 1);
	assert.equal(encodeURIComponent(deletes[0]).length, 7000);
	await assert.rejects(ts.removeDocumentsByIds('tenant', 'pages', ['a'.repeat(7000)]), /size limit/);
});

it('excludes every step of the current manual resync from obsolete page snapshots', async (t) => {
	const ts = await import('../modules/typesense.js?resync-snapshot');
	const pages = [{ id: 'legacy' }, { id: 'old', claim: 'previous' }, { id: 'first', claim: 'new_1' }, { id: 'last', claim: 'new_2' }];
	t.mock.method(ts.getTypesenseClient(), 'collections', () => ({ documents: () => ({
		export: async ({ include_fields }) => {
			assert.equal(include_fields, 'id,claim');
			return pages.map((page) => JSON.stringify(page)).join('\n');
		},
	}) }));
	assert.deepEqual(await ts.captureCrawledPageIds('tenant', 'parent', undefined, { excludeClaimPrefix: 'new_' }), ['legacy', 'old']);
});

it('propagates an exact deletion failure without reporting a partial total', async (t) => {
	const ts = await import('../modules/typesense.js?exact-id-failure');
	let calls = 0;
	t.mock.method(ts.getTypesenseClient(), 'collections', () => ({ documents: () => ({
		delete: async () => {
			if (++calls === 2) throw new Error('delete failed');
			return { num_deleted: 0 };
		},
	}) }));
	await assert.rejects(ts.removeDocumentsByIds('tenant', 'pages', Array.from({ length: 160 }, (_, index) => String(index))), /delete failed/);
	assert.equal(calls, 2);
});

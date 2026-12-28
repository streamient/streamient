import { TrashCleanup } from '../model/trash_cleanup.js';
import { Note } from '../model/note.js';
import { describe, it } from 'node:test';
import { Decision } from '../model/decision.js';
import assert from 'node:assert/strict';
import Typesense from 'typesense';
import { mockTenantWork } from './helpers/tenant-work.js';

describe('Typesense trash filters', () => {
	it('filters active content by default and preserves explicit trash filters', async (t) => {
		t.after(mockTenantWork());
		const pending = ['pending'];
		t.mock.method(Note, 'distinct', async (field, query) => {
			assert.equal(field, '_id');
			assert.deepEqual(query, { host_id: 'host-1', in_trash: true, is_indexed: false });
			return pending;
		});
		t.mock.method(TrashCleanup, 'distinct', async (field, query) => {
			assert.equal(field, 'source_id');
			assert.deepEqual(query, { host_id: 'host-1', type: 'notes' });
			return ['purged'];
		});
		t.mock.method(Decision, 'aggregate', async () => []);
		const originalClient = Typesense.Client;
		const collectionSearchCalls = [];
		const multiSearchCalls = [];
		let searchFailure;

		Typesense.Client = class FakeTypesenseClient {
			collections(name) {
				return {
					retrieve: async () => ({ fields: [] }),
					update: async () => {},
					documents: () => ({
						search: async (params) => {
							collectionSearchCalls.push({ collection: name, params });
							if (searchFailure) throw searchFailure;
							return { found: 0, hits: [] };
						},
					}),
				};
			}

			multiSearch = {
				perform: async (searches, params) => {
					multiSearchCalls.push({ searches, params });
					return { results: searches.searches.map(() => ({ found: 0, hits: [] })) };
				},
			};
		};

		try {
			const typesense = await import(`../modules/typesense.js?trash-filter-test=${Date.now()}`);

			await typesense.searchCollection('host-1', 'notes', 'deploy', {
				filter_by: 'project_id:=`project-1`',
			});
			await typesense.listDocuments('host-1', 'urls', {
				perPage: 1,
				filter_by: 'in_trash:=true',
			});
			await typesense.searchAll('host-1', 'deploy', {
				projectId: 'project-1',
				perPage: 1,
			});

			assert.match(collectionSearchCalls[0].params.filter_by, /project_id:=`project-1`/);
			assert.match(collectionSearchCalls[0].params.filter_by, /in_trash:=false/);
			assert.ok(collectionSearchCalls[0].params.filter_by.includes('source_id:!=[`pending`,`purged`]'));
			assert.equal(collectionSearchCalls[1].params.filter_by, 'in_trash:=true');

			const searches = multiSearchCalls[0].searches.searches;
			const filtersByCollection = new Map(searches.map((search) => [search.collection, search.filter_by || '']));
			for (const collection of ['st_notes_host-1', 'st_memory_host-1', 'st_urls_host-1', 'st_emails_host-1']) {
				assert.match(filtersByCollection.get(collection), /project_id:=`project-1`/);
				assert.match(filtersByCollection.get(collection), /in_trash:=false/);
			}
			assert.equal(filtersByCollection.get('st_pages_host-1'), 'project_id:=`project-1`');

			searchFailure = Object.assign(new Error('listing denied'), { httpStatus: 400 });
			assert.deepEqual(await typesense.listDocuments('host-1', 'notes', { perPage: 10 }), { found: 0, hits: [] });
			for (const perPage of [10, 500]) await assert.rejects(typesense.listDocuments('host-1', 'notes', { perPage, strict: true }), /listing denied/);

			pending.push(...Array.from({ length: 310 }, (_, i) => String(i).padStart(24, '0')));
			await typesense.searchCollection('host-1', 'notes', 'deploy', { strict: true });
			await typesense.listDocuments('host-1', 'notes', { strict: true });
			await typesense.getFilteredCount('host-1', 'notes');
			assert.equal(multiSearchCalls.length, 4);
			for (const { searches } of multiSearchCalls.slice(1)) {
				const [request] = searches.searches;
				assert.equal(request.collection, 'st_notes_host-1');
				assert.ok(request.filter_by.includes(pending.at(-1)));
			}
		} finally {
			Typesense.Client = originalClient;
		}
	});
});

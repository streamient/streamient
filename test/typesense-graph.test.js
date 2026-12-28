import { Note } from '../model/note.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCollectionName, searchGraphSimilarity } from '../modules/typesense.js';

test('graph similarity uses bounded grouped searches and preserves individual failures', async (t) => {
	t.mock.method(Note, 'distinct', async () => []);
	const requests = [];
	const nodes = Array.from({ length: 25 }, (_, index) => ({
		type: index % 2 ? 'notes' : 'memory',
		name: `node-${index}`,
		project_id: `project-${index % 3}`,
	}));
	const client = { multiSearch: { async perform({ searches }) {
		requests.push(searches);
		if (requests.length === 2) throw new Error('Transport failed');
		return { results: searches.map((search) => {
			if (search.q === 'node-2') return { code: 404, error: 'Collection unavailable' };
			if (search.q === 'node-5') return {};
			if (search.q === 'node-6') return { found: 1, grouped_hits: [{ hits: [] }] };
			if (search.q === 'node-7') return { found: 8, grouped_hits: [{ hits: [{ document: { id: 'only-one' } }] }] };
			if (search.q === 'node-8') return { found: 1, grouped_hits: [{ hits: [{ document: { id: 'valid' } }] }, null] };
			return { found: 1, grouped_hits: [{ hits: [{ document: { id: 'chunk-id', source_id: search.q }, vector_distance: 0.2 }] }] };
		}) };
	} } };
	const outcomes = await searchGraphSimilarity('host', nodes, { client });
	assert.deepEqual(requests.map((searches) => searches.length), [10, 10, 5]);
	assert.equal(requests[0][0].collection, buildCollectionName('memory', 'host'));
	assert.equal(requests[0][1].collection, buildCollectionName('notes', 'host'));
	assert.match(requests[0][0].filter_by, /project-0/);
	assert.match(requests[0][1].filter_by, /in_trash/);
	assert.ok(requests.flat().every((search) => search.query_by === 'embedding' && search.group_by === 'source_id' && search.per_page === 4 && search.include_fields === 'id,source_id'));
	assert.equal(outcomes[2].error.message, 'Collection unavailable');
	for (const index of [5, 6, 7, 8]) assert.match(outcomes[index].error.message, /Incomplete/);
	assert.ok(outcomes.slice(10, 20).every((outcome) => outcome.error?.message === 'Transport failed'));
	assert.deepEqual(outcomes[20].result.hits, [{ document: { id: 'node-20', source_id: 'node-20' }, vector_distance: 0.2 }]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { getConnectionsForItem } from '../services/graph_service.js';
import { GraphLink } from '../model/graph_link.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';

test('manual links and the current item do not consume the shared-tag suggestion limit', async t => {
	const links = Array.from({ length: 50 }, (_, i) => i % 2 ? { source_id: 'current', target_id: String(i) } : { target_id: 'current', source_id: String(i) });
	t.mock.method(GraphLink, 'find', () => ({ lean: async () => links }));
	t.mock.method(Note, 'findOne', () => ({ select: () => ({ lean: async () => ({ tags: ['shared'] }) }) }));
	for (const Model of [Note, Memory, Url]) {
		t.mock.method(Model, 'find', filter => {
			assert.equal(filter.host_id, 'tenant');
			assert.deepEqual(filter.in_trash, { $ne: true });
			const ids = ['current', ...links.map((_, i) => String(i)), Model.modelName];
			return { select: () => ({ limit: n => ({ lean: async () => ids.filter(id => !filter._id.$nin.includes(id)).slice(0, n).map(_id => ({ _id, tags: ['shared'] })) }) }) };
		});
	}
	const result = await getConnectionsForItem('tenant', 'current');
	assert.deepEqual(result.tag_connections.map(entry => entry.id), [Note, Memory, Url].map(Model => Model.modelName));
	assert.equal(result.links.length, 50);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { SearchFilters } from '../modules/search_filters.js';

function loadService(name, dependencies) {
	const source = readFileSync(new URL('../services/' + name + '_service.js', import.meta.url), 'utf8');
	const context = vm.createContext({ createLogger: () => ({ warn() {} }), ...dependencies });
	vm.runInContext(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''), context);
	return context;
}

function chatFixture() {
	const writes = [];
	const projects = [{ _id: 'p1', name: 'Default' }, { _id: 'p2', name: 'Archive' }];
	const chat = loadService('ai_chat', {
		SearchFilters, searchAll: async () => ({}), hasLlmApiKey: async () => true,
		nlSearchCompletion: async () => JSON.stringify({ intent: 'action', action_type: 'move_to_project', params: { project_name: 'Default', project_id: 'p1', item_type: 'notes' } }),
		conversationSearch: async () => ({ results: {}, conversation: { answer: 'No change.' } }),
		listProjects: async () => projects,
		noteService: { updateNote: async (host, id, data) => { writes.push([id, data.project]); if (id === 'b') throw Error('busy'); return { id }; } },
		memoryService: {}, urlService: {}, emailIngestService: {},
	});
	const send = (query) => chat.processChatStream({ query, projectId: 'p1', conversationId: 'conversation', contextResults: ['a', 'b'].map(id => ({ id, type: 'notes', project_id: 'p3' })) });
	return { writes, projects, chat, send };
}

test('AI questions, negation and conversational classification cannot move visible records', async () => {
	const { writes, send, chat } = chatFixture();
	for (const query of ['Move these results to Review, then copy them to the Archive project', 'Move none of these results to the Archive project', 'Move no items to project Archive', 'Move only the first of these results to project Archive', 'Do not move these results to the Archive project.', 'How do I move these results to the Archive project?', 'Move these results to the Archive project?', 'Please never move these results to project Archive']) await send(query);
	chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'conversation' });
	await send('Move the results to the Archive project');
	assert.deepEqual(writes, []);
});

test('a missing or ambiguous destination cannot fall back to the current project or model suggestion', async () => {
	const { writes, projects, send } = chatFixture();
	await send('Move the results to the Archvie project');
	await send('Move the results to project Archive Project');
	projects.push({ _id: 'p4', name: 'ARCHIVE' });
	await send('Move the results to project Archive');
	assert.deepEqual(writes, []);
});

test('chat previews filtered moves and accepts the exact suggested follow-up', async () => {
	const { writes, send, chat } = chatFixture();
	chat.searchAll = async () => ({ notes: { hits: [{ document: { id: 'a', project_id: 'p3' } }] } });
	const preview = await send('Move all notes about onboarding to the Archive project');
	assert.deepEqual(writes, []);
	const command = preview.answer.match(/Move these results .+$/)[0];
	await chat.processChatStream({ query: command, conversationId: 'conversation', contextResults: preview.metadata.results });
	assert.deepEqual(writes, [['a', 'p2']]);
});

test('partial moves count actual writes and keep failed references for retry', async () => {
	const { writes, send } = chatFixture();
	const { metadata: { action } } = await send('Please move these results to the Archive project.');
	assert.deepEqual(writes, [['a', 'p2'], ['b', 'p2']]);
	assert.deepEqual([action.attempted, action.moved, action.failed, action.completed], [2, 1, 1, false]);
	assert.deepEqual(structuredClone(action.failed_items), [{ id: 'b', type: 'notes' }]);
});

test('graph cache respects each threshold, including zero', async () => {
	const cache = new Map();
	const graphService = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		cacheGet: async key => cache.get(key), cacheSet: async (key, value) => cache.set(key, value),
		listDocuments: async (host, type) => ({ hits: type === 'notes' ? ['a', 'b'].map(id => ({ document: { id, title: id } })) : [] }),
		searchCollection: async (host, type, query) => ({ hits: [{ document: { id: query === 'a' ? 'b' : 'a' }, vector_distance: 0.4 }] }),
	});
	const source = readFileSync(new URL('../routes/api.js', import.meta.url), 'utf8');
	const start = source.indexOf("router.get('/graph',");
	let get;
	vm.runInNewContext(source.slice(start, source.indexOf('\n});', start) + 4), { router: { get: (_, handler) => { get = handler; } }, graphService });
	const res = { status(status) { this.code = status; return this; }, json(data) { this.result = data; } };
	for (const [threshold, count] of [['0.5', 1], ['0.9', 0], ['0', 1], [undefined, 0]]) {
		await get({ host_id: 'h', query: { include_tags: 'false', include_semantic: 'true', semantic_threshold: threshold } }, res);
		assert.equal(res.result.edges.length, count);
	}
	await get({ host_id: 'h', query: { semantic_threshold: '1.5' } }, res);
	assert.equal(res.code, 400);
});

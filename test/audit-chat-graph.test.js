import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { SearchFilters } from '../modules/search_filters.js';

function loadService(name, dependencies) {
	const source = readFileSync(new URL('../services/' + name + '_service.js', import.meta.url), 'utf8');
	const context = vm.createContext({ createLogger: () => ({ warn() {}, error() {} }), createHash, SearchFilters, ...dependencies });
	vm.runInContext(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''), context);
	return context;
}

const version = '2026-12-10T13:45:56.123Z';
function chatFixture() {
	const writes = [];
	const guards = [];
	const projects = [{ _id: 'p1', name: 'Default' }, { _id: 'p2', name: 'Archive' }];
	const chat = loadService('ai_chat', {
		SearchFilters, SearchResults: class { async list() { return { items: [] }; } async movePreview() { return []; } }, hasLlmApiKey: async () => true,
		nlSearchCompletion: async () => JSON.stringify({ intent: 'action', action_type: 'move_to_project', params: { project_name: 'Default', project_id: 'p1', item_type: 'notes' } }),
		conversationSearch: async () => ({ results: {}, conversation: { answer: 'No change.' } }),
		listProjects: async () => projects,
		noteService: { updateNote: async (host, id, data, ctx) => { guards.push(ctx); writes.push([id, data.project]); if (id === 'b') throw Error('busy'); return { id }; } },
		memoryService: {}, urlService: {}, emailIngestService: {},
	});
	const send = (query) => chat.processChatStream({ query, projectId: 'p1', conversationId: 'conversation', contextResults: ['a', 'b'].map(id => ({ id, type: 'notes', project_id: 'p3', version })) });
	return { writes, projects, chat, send, guards };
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
	const { writes, send, chat, guards } = chatFixture();
	chat.SearchResults.prototype.list = async (filters, types) => {
		assert.equal(filters.project_id, 'p1');
		assert.equal(filters.query, 'onboarding');
		assert.deepEqual([...types], ['notes']);
		return { items: [{ id: 'a', type: 'notes', project_id: 'p1', version }] };
	};
	const preview = await send('Move all notes about onboarding to the Archive project');
	assert.deepEqual(writes, []);
	const command = preview.answer.match(/Move these results .+$/)[0];
	await chat.processChatStream({ query: command, conversationId: 'conversation', contextResults: preview.metadata.results });
	assert.deepEqual(writes, [['a', 'p2']]);
	assert.deepEqual(structuredClone(guards), [{ expected_updated_at: version, expected_project: 'p1' }]);
});

test('partial moves count actual writes and keep failed references for retry', async () => {
	const { writes, send } = chatFixture();
	const { metadata: { action } } = await send('Please move these results to the Archive project.');
	assert.deepEqual(writes, [['a', 'p2'], ['b', 'p2']]);
	assert.deepEqual([action.attempted, action.moved, action.failed, action.completed], [2, 1, 1, false]);
	assert.deepEqual(structuredClone(action.failed_items), [{ id: 'b', type: 'notes', project_id: 'p3', version }]);
});

test('first-turn questions, URLs and mismatched actions do not create records', async () => {
	const { chat, writes } = chatFixture();
	chat.noteService.createNote = chat.memoryService.storeMemory = chat.urlService.saveUrl = async () => { writes.push('created'); return {}; };
	for (const [action_type, query] of [['create_note', 'What is the name of the author?'], ['create_note', 'How do I create a note?'], ['create_note', 'Do not create a note'], ['create_memory', 'Remember the note?'], ['create_memory', 'Remember when we shipped'], ['create_memory', 'Remember who wrote the proposal'], ['create_note', 'Remember this detail'], ['save_url', 'Review https://example.com']]) {
		chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'action', action_type, params: { url: 'https://example.com' } });
		for (const request of [chat.processChat, chat.processChatStream]) assert.equal((await request({ query })).answer, 'No change.');
	}
	assert.deepEqual(writes, []);
});

test('a move preview extracts the topic and type even if classification fails', async () => {
	const { chat, send } = chatFixture();
	chat.nlSearchCompletion = async () => { throw Error('offline'); };
	const previews = [];
	chat.SearchResults.prototype.list = async (filters, types) => {
		previews.push([filters.query, ...types]);
		return { items: [] };
	};
	await send('Move all emails about onboarding to project Archive');
	await send('Move notes to project Archive');
	assert.deepEqual(previews, [['onboarding', 'emails'], ['', 'notes']]);
});

test('a scoped move to the same project never searches other projects', async () => {
	const { chat, send } = chatFixture();
	let calls = 0;
	chat.SearchResults.prototype.list = async () => { calls++; return { items: [] }; };
	const result = await send('Move reports to project Default');
	assert.equal(calls, 0);
	assert.match(result.answer, /No matching/);
});

test('chat requires the preview version and source, and never retries stale writes unguarded', async () => {
	const { chat } = chatFixture();
	const request = contextResults => chat.processChat({ query: 'Move these results to project Archive', contextResults });
	const item = { id: 'a', type: 'notes', project_id: 'p1', version };
	let calls = 0;
	chat.noteService.updateNote = async (host, id, data, ctx) => {
		calls++;
		return ctx.expected_updated_at === version && ctx.expected_project === 'p1' ? null : { id };
	};
	assert.match((await request([])).answer, /select the records in Search and choose Move/);
	for (const bad of [{ version: '' }, { version: '1796910356' }, { project_id: '' }]) assert.equal((await request([{ ...item, ...bad }])).action.moved, 0);
	assert.equal(calls, 0);
	const failed = await request([item]);
	assert.equal(failed.action.moved, 0);
	assert.equal((await request(failed.action.failed_items)).action.moved, 0);
	assert.equal(calls, 2);
});

test('chat previews mark empty and partial result sets, and MCP directs moves to web Search', async () => {
	const { chat, send, writes } = chatFixture();
	const query = 'Move notes about onboarding to project Archive';
	const empty = await send(query);
	assert.equal(empty.metadata.displayIn, 'panel');
	assert.equal(empty.metadata.results.length, 0);
	const items = [{ id: 'a', type: 'notes', project_id: 'p1', version }];
	chat.SearchResults.prototype.list = async () => ({ items, total: 12 });
	const preview = await send(query);
	assert.match(preview.answer, /Partial preview.*1 of 12.*only the records shown/);
	for (const command of [query, 'Move these results to project Archive']) {
		const result = await chat.processChat({ query: command, mcp: true, contextResults: items });
		assert.match(result.answer, /Search in the Streamient web app.*choose Move/);
		assert.doesNotMatch(result.answer, /Move these results/);
		assert.equal(result.action, null);
	}
	assert.deepEqual(writes, []);
});

test('chat directs deletes to Search and Trash and never confirms them', async () => {
	const { chat, send, writes } = chatFixture();
	chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'action', action_type: 'delete', params: { item_ids: ['a'] } });
	const result = await send('Delete these records');
	assert.match(result.answer, /Search.*Delete.*Trash/);
	assert.equal(result.metadata.action, null);
	assert.deepEqual(writes, []);
});

test('chat keeps the selected or default project even if the model names another project', async () => {
	const { chat, projects, writes } = chatFixture();
	projects[1].is_default = true;
	chat.noteService.createNote = chat.memoryService.storeMemory = chat.urlService.saveUrl = async (_, host, data) => { writes.push(data.project); return data; };
	for (const [action_type, query] of [['create_note', 'Create a note about billing'], ['create_memory', 'Remember the billing date'], ['save_url', 'Save https://example.org']]) {
		chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'action', action_type, params: { project_name: 'Default', project_id: 'p1', url: 'https://example.org' } });
		await chat.processChat({ query, projectId: 'p2' });
		await chat.processChatStream({ query });
		await chat.processChatStream({ query, projectId: 'retired' });
	}
	assert.deepEqual(writes, Array(6).fill('p2'));
});

test('explicit creation destinations must be unique and agree with the selected scope', async () => {
	const { chat, projects, writes } = chatFixture();
	chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'action', action_type: 'create_note', params: { project_name: 'Default', project_id: 'p1' } });
	chat.noteService.createNote = async (_, host, data) => { writes.push(data.project); return data; };
	const query = 'Create a note about onboarding in project Archive';
	const conflict = await chat.processChat({ query, projectId: 'p1' });
	assert.match(conflict.answer, /Select the requested project/);
	assert.equal(conflict.action, null);
	for (const query of ['Create a note in the Archive project about billing', 'Create a note in the Archive project: billing']) {
		assert.match((await chat.processChat({ query, projectId: 'p1' })).answer, /Select the requested project/);
	}
	await chat.processChat({ query });
	await chat.processChatStream({ query: 'Create a note about onboarding in the "Archive" project.', projectId: 'p2' });
	projects.push({ _id: 'p3', name: 'Archive' });
	assert.equal((await chat.processChat({ query })).action, null);
	assert.equal((await chat.processChat({ query: query + 'X' })).action, null);
	assert.deepEqual(writes, ['p2', 'p2']);
});

test('unavailable versionless cards require review in Search before any writes', async () => {
	const { chat, writes } = chatFixture();
	const contextResults = [{ id: 'a', type: 'notes', project_id: 'p1', version }, { id: 'b_0', source_id: 'b', _type: 'notes', project_id: 'p1', updated_at: 1700000000 }];
	const result = await chat.processChat({ query: 'Move these results to project Archive', contextResults });
	assert.match(result.answer, /Nothing moved.*Search.*choose Move/);
	assert.equal(result.action.attempted, 0);
	assert.deepEqual(writes, []);
});

test('chat cancellation during classification or project lookup stops before writing', async () => {
	for (const method of ['processChat', 'processChatStream']) {
		for (const step of ['classify', 'projects']) {
			const { chat, writes, projects } = chatFixture();
			const controller = new AbortController();
			chat.nlSearchCompletion = async ({ signal }) => {
				assert.equal(signal, controller.signal);
				if (step === 'classify') controller.abort();
				return JSON.stringify({ intent: 'action', action_type: 'create_note' });
			};
			chat.listProjects = async () => { if (step === 'projects') controller.abort(); return projects; };
			chat.noteService.createNote = async () => { writes.push('created'); return {}; };
			await assert.rejects(chat[method]({ query: 'Create a note about billing', signal: controller.signal }), { name: 'AbortError' });
			assert.deepEqual(writes, []);
		}
	}
});

test('chat forwards cancellation to both analysis and legacy retrieval and completions', async () => {
	const { chat } = chatFixture();
	const { signal } = new AbortController();
	const received = [];
	chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'analysis', query: 'billing' });
	chat.prepareAnalysisTurn = async () => ({ save: async () => {} });
	chat.searchAll = async (_, query, options) => { received.push(options.signal); return {}; };
	chat.chatCompletion = chat.chatModelCompletion = async options => { received.push(options.signal); return 'Done'; };
	await chat.processChatStream({ query: 'Summarize billing', signal });
	await chat.processChat({ query: 'Summarize billing', signal });
	await chat.aiChatSearch('host', 'billing', { signal });
	assert.equal(received.length, 6);
	assert.ok(received.every(value => value === signal));
});

test('graph cache respects each threshold, including zero', async () => {
	const cache = new Map();
	const graphService = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		cacheGet: async key => cache.get(key), cacheSet: async (key, value) => cache.set(key, value),
		listDocuments: async (host, type) => ({ hits: type === 'notes' ? ['a', 'b'].map(id => ({ document: { id, title: id, project_id: 'p1' } })) : [] }),
		searchGraphSimilarity: async (_host, nodes) => nodes.map(({ name }) => ({ result: { hits: [{ document: { id: name === 'a' ? 'b' : 'a' }, vector_distance: 0.4 }] } })),
	});
	const source = readFileSync(new URL('../routes/api.js', import.meta.url), 'utf8');
	const start = source.indexOf("router.get('/graph',");
	let get;
	vm.runInNewContext(source.slice(start, source.indexOf('\n});', start) + 4), { router: { get: (_, handler) => { get = handler; } }, graphService, log: { error() {} } });
	const res = { status(status) { this.code = status; return this; }, json(data) { this.result = data; } };
	for (const [threshold, count] of [['0.5', 1], ['0.9', 0], ['0', 1], [undefined, 0]]) {
		await get({ host_id: 'h', query: { include_tags: 'false', include_semantic: 'true', semantic_threshold: threshold } }, res);
		assert.equal(res.result.edges.length, count);
	}
	await get({ host_id: 'h', query: { semantic_threshold: '1.5' } }, res);
	assert.equal(res.code, 400);
});

test('graph splits the 500 node cap fairly and reports inference limits', async () => {
	const calls = [];
	const graphService = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		cacheGet: async () => undefined, cacheSet: async () => {},
		listDocuments: async (_host, type, { perPage, page = 1, strict }) => {
			assert.equal(strict, true);
			calls.push(type);
			const found = type === 'notes' ? 600 : type === 'memory' ? 300 : 4;
			const hits = Array.from({ length: Math.min(perPage, found - ((page - 1) * perPage)) }, (_, index) => ({ document: { id: `${type}-${page}-${index}`, tags: ['tag'], project_id: 'p1' } }));
			return { found, hits };
		},
		searchGraphSimilarity: async (_host, nodes) => {
			assert.equal(nodes.length, 50);
			assert.ok(nodes.every((node) => node.project_id === 'p1'));
			return nodes.map(() => ({ result: { hits: [] } }));
		},
	});
	const { nodes, metadata } = await graphService.getGraphData('host', { includeSemantic: true });
	assert.equal(nodes.length, 500);
	assert.deepEqual(Array.from(nodes.slice(0, 4), node => node.type), ['notes', 'memory', 'urls', 'notes']);
	assert.equal(nodes.filter(node => node.type === 'notes').length, 248);
	assert.equal(nodes.filter(node => node.type === 'memory').length, 248);
	assert.equal(calls.length, 5);
	assert.deepEqual(structuredClone(metadata), {
		partial: false, failed_sources: [], truncated: true, node_limit: 500, total_nodes: 904,
		nodes_truncated: true, tags_truncated: true, semantic_truncated: true,
	});
});

test('graph preserves healthy sources through partial failure and scopes inferred edges to a project', async () => {
	const cache = new Map();
	let urlFails = true;
	let semanticFails = true;
	const docs = {
		notes: [{ id: 'n1', title: 'n1', tags: ['shared'], project_id: 'p1' }, { id: 'n2', title: 'n2', tags: ['shared'], project_id: 'p2' }, { id: 'n3', title: 'n3', tags: ['shared'], project_id: 'p1' }],
		memory: [{ id: 'm1', title: 'm1', tags: ['shared'], project_id: 'p1' }],
		urls: [{ id: 'u1', title: 'u1', tags: ['shared'], project_id: 'p1' }],
	};
	const graphService = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {},
		GraphLink: { find: () => ({ lean: async () => [{ _id: 'manual', source_id: 'n1', source_type: 'notes', target_id: 'n2', target_type: 'notes' }] }) },
		cacheGet: async (key) => cache.get(key), cacheSet: async (key, value) => cache.set(key, value),
		listDocuments: async (_host, type) => {
			if (type === 'urls' && urlFails) throw Error('unavailable');
			return { found: docs[type].length, hits: docs[type].map(document => ({ document })) };
		},
		searchGraphSimilarity: async (_host, nodes) => nodes.map(({ type }) => type === 'memory' && semanticFails
			? { error: Error('timeout') }
			: { result: { hits: docs[type].map(document => ({ document, vector_distance: 0.1 })) } }),
	});
	const first = await graphService.getGraphData('host', { includeSemantic: true });
	assert.deepEqual(Array.from(first.metadata.failed_sources), ['urls', 'semantic:memory']);
	assert.equal(first.metadata.partial, true);
	assert.equal(first.metadata.total_nodes, null);
	assert.equal(first.nodes.length, 4);
	assert.equal(first.edges.filter(edge => edge.source === 'n2' || edge.target === 'n2').length, 1);
	assert.ok(first.edges.some(edge => edge.edge_type === 'semantic' && edge.source === 'n1' && edge.target === 'n3'));
	semanticFails = false;
	const retry = await graphService.getGraphData('host', { includeSemantic: true });
	assert.deepEqual(Array.from(retry.metadata.failed_sources), ['urls']);
	urlFails = false;
	const repaired = await graphService.getGraphData('host', { includeSemantic: true });
	assert.equal(repaired.metadata.partial, false);
	assert.equal(repaired.metadata.total_nodes, 5);
	assert.ok(repaired.edges.some(edge => edge.edge_type === 'tag' && (edge.source === 'u1' || edge.target === 'u1')));
});

test('semantic graph reports omitted candidates even below the node sample cap', async () => {
	const hits = Array.from({ length: 10 }, (_, i) => ({ document: { id: String(i), project_id: 'p1', title: 'Topic' }, vector_distance: 0.01 }));
	const graph = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		cacheGet: async () => undefined, cacheSet: async () => {},
		listDocuments: async (_host, type) => ({ found: type === 'notes' ? hits.length : 0, hits: type === 'notes' ? hits : [] }),
		searchGraphSimilarity: async (_host, nodes) => nodes.map(() => ({ result: { found: hits.length, hits: hits.slice(0, 4) } })),
	});
	const { metadata } = await graph.getGraphData('host', { includeSemantic: true });
	assert.equal(metadata.nodes_truncated, false);
	assert.equal(metadata.semantic_truncated, true);
	assert.equal(metadata.truncated, true);
	assert.equal(metadata.partial, false);
});

test('MCP graph bounds node queries and edges and keeps manual links first', async () => {
	const calls = [];
	const graph = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {},
		GraphLink: { find(filter) {
			assert.equal(filter.host_id, 'host');
			assert.equal(filter.$and[0].$or[0].source_type, 'notes');
			const query = {
				select: () => query, sort: () => query, limit: (limit) => { assert.equal(limit, 3); return query; },
				lean: async () => [{ _id: 'manual', source_id: 'notes-0', source_type: 'notes', target_id: 'memory-0', target_type: 'memory' }],
			};
			return query;
		} },
		cacheGet: async () => undefined, cacheSet: async () => {},
		listDocuments: async (_host, type, { perPage }) => {
			calls.push(perPage);
			return { found: 100, hits: Array.from({ length: perPage }, (_, index) => ({ document: { id: `${type}-${index}`, project_id: 'p1', tags: ['shared'] } })) };
		},
	});
	const { nodes, edges, metadata } = await graph.getGraphData('host', { mcp: true, node_limit: 4, edge_limit: 2, includeSemantic: true });
	assert.deepEqual(calls, [4, 4, 4]);
	assert.deepEqual(Array.from(nodes, (node) => node.id), ['notes-0', 'memory-0', 'urls-0', 'notes-1']);
	assert.equal(edges.length, 2);
	assert.equal(edges[0].id, 'manual');
	assert.ok(edges.every((edge) => nodes.some((node) => node.id === edge.source) && nodes.some((node) => node.id === edge.target)));
	assert.equal(metadata.edge_limit, 2);
	assert.equal(metadata.total_nodes, 300);
	assert.equal(metadata.truncated, true);
	assert.equal(metadata.nodes_truncated, true);
	assert.equal(metadata.edges_truncated, true);
	assert.equal(metadata.semantic_truncated, true);
	assert.equal(metadata.partial, false);
});

test('graph exposes incomplete listing pages while retaining returned nodes', async () => {
	const graph = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		listDocuments: async (_host, type, { page = 1 }) => {
			const count = type === 'notes' ? (page === 1 ? 250 : 1) : 1;
			const hits = Array.from({ length: count }, (_, i) => ({ document: { id: `${type}-${page}-${i}`, project_id: 'p1' } }));
			return { found: type === 'notes' ? 252 : 1, hits, search_cutoff: type === 'notes' && page === 2, partial: type === 'urls' };
		},
	});
	const { nodes, metadata } = await graph.getGraphData('host', { includeTags: false });
	assert.equal(nodes.length, 253);
	assert.deepEqual(Array.from(metadata.failed_sources), ['notes', 'urls']);
	assert.equal(metadata.partial, true);
	assert.equal(metadata.total_nodes, null);
});

test('graph reports missing groups, short pages and invalid nodes while keeping healthy results', async () => {
	const graph = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		listDocuments: async (_host, type, { page = 1 }) => {
			const hit = { document: { id: type } };
			if (type === 'notes') return { found: 1, hits: [hit], grouped_hits: [{ hits: [hit] }, { hits: [] }] };
			if (type === 'memory') return { found: 3, hits: [hit, {}, hit] };
			return { found: 252, hits: page === 1 ? Array.from({ length: 250 }, (_, i) => ({ document: { id: String(i) } })) : [hit] };
		},
	});
	const { nodes, metadata } = await graph.getGraphData('host', { includeTags: false });
	assert.equal(nodes.length, 253);
	assert.deepEqual(Array.from(metadata.failed_sources), ['notes', 'memory', 'urls']);
	assert.equal(metadata.partial, true);
	assert.equal(metadata.total_nodes, null);
});

test('duplicate tags do not create self-links or consume the per-tag node limit', async () => {
	const notes = [
		{ id: 'n1', tags: Array(40).fill('tag'), project_id: 'p1' },
		{ id: 'n2', tags: ['tag'], project_id: 'p1' },
	];
	const graph = loadService('graph', {
		Note: {}, Memory: {}, Url: {}, Email: {}, GraphLink: { find: () => ({ lean: async () => [] }) },
		cacheGet: async () => undefined, cacheSet: async () => {},
		listDocuments: async (_host, type) => ({ hits: type === 'notes' ? notes.map(document => ({ document })) : [] }),
	});
	const { edges, metadata } = await graph.getGraphData('host');
	assert.deepEqual(structuredClone(edges), [{ source: 'n1', target: 'n2', label: 'tag', edge_type: 'tag' }]);
	assert.equal(metadata.tags_truncated, false);
});

test('a move on indexed cards refreshes versions and needs a second command', async () => {
	const { chat, writes } = chatFixture();
	const query = 'Move these results to project Archive';
	chat.SearchResults.prototype.movePreview = async () => [{ id: 'a', type: 'notes', project_id: 'p1', version }];
	const preview = await chat.processChatStream({ query, contextResults: [{ id: 'a', type: 'notes', project_id: 'p1' }] });
	assert.equal(preview.metadata.displayIn, 'panel');
	assert.equal(preview.metadata.results[0].version, version);
	assert.deepEqual(writes, []);
	await chat.processChatStream({ query, contextResults: preview.metadata.results });
	assert.deepEqual(writes, [['a', 'p2']]);
});

test('model suggestions on a conversational turn never become action confirmations', async () => {
	const { chat } = chatFixture();
	chat.nlSearchCompletion = async () => JSON.stringify({ intent: 'conversation' });
	for (const type of ['delete', 'move_to_project', 'create_note']) {
		chat.conversationSearch = async () => ({ results: {}, conversation: { answer: 'Done!' }, action: { type, completed: true } });
		const result = await chat.processChat({ query: 'What can I change?', mcp: true });
		assert.equal(result.action, null);
		assert.match(result.answer, /Search|No changes/);
	}
});

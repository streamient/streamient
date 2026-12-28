import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { getTypesenseClient } from '../modules/typesense.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';

const noChoice = 'No current choice is available.';
const hostId = 'decision-chat-panel';
const projectId = '507f1f77bcf86cd799439011';
const chatScript = readFileSync(new URL('../public/js/chat.js', import.meta.url), 'utf8');

function mockChat(t) {
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	noHealth(t);
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => undefined);
	t.mock.method(getCache(), 'set', async () => {});
	const decision = {
		_id: '507f1f77bcf86cd799439012', project: projectId, key: 'release-day', version: 1, updatedAt: new Date(),
		current: { title: 'Release day', content: 'Tuesday', tags: [] },
	};
	t.mock.method(Decision, 'aggregate', async () => [{ count: decision.current ? [{ total: 1 }] : [], rows: decision.current ? [decision] : [] }]);
	const ts = getTypesenseClient();
	const history = [];
	t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => ({ fields: [] }),
		update: async () => {},
		documents: () => ({
			search: async ({ filter_by }) => {
				assert.equal(name, 'conversation_store');
				const latest = history.findLast(({ conversation_id }) => filter_by.includes(conversation_id));
				return latest ? { found: 1, hits: [{ document: latest }] } : { found: 0, hits: [] };
			},
			import: async (rows) => {
				assert.equal(name, 'conversation_store');
				history.push(...rows);
				return rows.map(() => ({ success: true }));
			},
		}),
	}));
	t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
	t.mock.method(ts.multiSearch, 'perform', async ({ searches }) => ({ results: searches.map(() => ({ found: 0, hits: [] })) }));
	const intents = {
		'What is the release day?': { intent: 'conversation', query: 'release day' },
		'Shipping date please': { intent: 'conversation', query: 'shipping date', topic_relation: 'follow_up' },
		'And now?': { intent: 'conversation', query: '', topic_relation: 'follow_up' },
		'What are the missing notes?': { intent: 'conversation', query: 'missing', types: ['notes'], topic_relation: 'new' },
	};
	t.mock.method(global, 'fetch', async (url, { body, method }) => {
		if (method === 'PUT') return Response.json({});
		assert.match(url, /\/chat\/completions$/);
		const { messages: [{ content: system }, { content: query }], stream } = JSON.parse(body);
		const intent = intents[query.startsWith('{') ? JSON.parse(query).query : query];
		const answer = system.startsWith('You classify') ? JSON.stringify(intent)
			: system.includes('Tuesday') ? 'Tuesday' : system.includes('no current choice') ? noChoice : 'No matching notes.';
		const choice = stream ? { delta: { content: answer } } : { message: { content: answer } };
		const payload = { choices: [{ ...choice, finish_reason: 'stop' }] };
		return stream ? new Response(`data: ${JSON.stringify(payload)}\n\n`) : Response.json(payload);
	});
	return decision;
}

function chatSidebar(send) {
	const node = () => {
		const classes = new Set();
		return {
			style: {}, dataset: {}, children: [], listeners: {},
			classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
			appendChild(child) { this.children.push(child); }, focus() {}, remove() {},
			addEventListener(event, listener) { this.listeners[event] = listener; },
		};
	};
	const input = node(), button = node(), panel = node(), list = node(), page = node(), messages = node();
	panel.classList.add('d-none');
	const elements = {
		'chat-input': input, 'chat-send': button, 'chat-results-panel': panel, 'chat-results-list': list,
		'page-content': page, 'chat-messages': messages, 'chat-assistant-avatar-template': { content: { cloneNode: node } },
	};
	const context = vm.createContext({
		window: { currentProjectId: projectId, addEventListener() {} },
		document: { getElementById: (id) => elements[id], createElement: node },
		makeAvatar: () => '', typeBadgeClass: () => '', __user_name: 'Fixture', AbortController, TextDecoder,
		fetch: async (url, options) => {
			assert.equal(url, '/api/v1/chat/stream');
			const { query, conversation_id, project_id } = JSON.parse(options.body);
			const { answer, results, displayIn, conversationId } = await send(query, conversation_id, project_id);
			return new Response(`event: token\ndata: ${JSON.stringify({ text: answer })}\n\nevent: done\ndata: ${JSON.stringify({ results, display_in: displayIn, conversation_id: conversationId })}\n\n`);
		},
	});
	vm.runInContext(chatScript, context);
	vm.runInContext('initChat()', context);
	return {
		panel, list, page,
		async ask(query) {
			input.value = query;
			await button.listeners.click();
			return messages.children.at(-1).children.at(-1).textContent;
		},
	};
}

for (const transport of [processChat, processChatStream]) {
	test(`${transport.name} clears decision cards when the current choice is revoked`, async (t) => {
		const decision = mockChat(t);
		let response;
		async function send(query, conversationId, scope = projectId) {
			const result = await transport({ hostId, userId: 'fixture-user', includeEmails: false, query, conversationId, projectId: scope });
			const answer = result.stream ? (await Array.fromAsync(result.stream)).join('') : result.answer;
			response = { ...(result.metadata || result), answer };
			return response;
		}
		const sidebar = transport === processChatStream ? chatSidebar(send) : null;
		let conversationId;
		async function ask(query) {
			if (sidebar) assert.equal(await sidebar.ask(query), response.answer);
			else await send(query, conversationId);
			conversationId ??= response.conversationId;
			assert.equal(response.conversationId, conversationId);
		}

		await ask('What is the release day?');
		assert.equal(response.answer, 'Tuesday');
		assert.equal(response.displayIn, 'panel');
		assert.equal(response.results[0].content, 'Tuesday');
		if (sidebar) {
			assert.equal(sidebar.panel.classList.contains('d-none'), false);
			assert.equal(sidebar.page.classList.contains('d-none'), true);
			assert.equal(typeof sidebar.list.children[0].listeners.click, 'function');
		}
		decision.current = null;
		for (const query of ['Shipping date please', 'And now?']) {
			await ask(query);
			assert.equal(response.answer, noChoice);
			assert.deepEqual(response.results, []);
			if (sidebar) {
				assert.equal(sidebar.panel.classList.contains('d-none'), true, 'the stale Tuesday card panel is hidden');
				assert.equal(sidebar.page.classList.contains('d-none'), false);
			}
			assert.equal(response.displayIn, 'panel');
		}
		await ask('What are the missing notes?');
		assert.equal(response.answer, 'No matching notes.');
		assert.deepEqual(response.results, []);
		assert.equal(response.displayIn, 'chat');
	});
}

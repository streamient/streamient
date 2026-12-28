import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient } from '../modules/typesense.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';

const oid = () => new mongoose.Types.ObjectId();
const hostId = 'decision-chat-routing';

function fixture(t, transport) {
	const userId = String(oid());
	const projectA = oid();
	const projectB = oid();
	const releases = [projectA, projectB].map((project, i) => ({
		_id: oid(), project, key: 'release-day', version: 1, updatedAt: new Date(),
		current: { title: 'Release day', content: i ? 'Wednesday' : 'Tuesday', tags: [] },
	}));
	const history = [];
	const historyReads = [];
	const indexed = [];
	const classifications = [];
	const notes = buildCollectionName('notes', hostId);
	const memory = buildCollectionName('memory', hostId);

	t.mock.method(Decision, 'aggregate', async ([{ $match }]) => {
		assert.equal($match.host_id, hostId);
		const rows = releases.filter((row) => row.current &&
			(!$match.project || $match.project.equals(row.project)) &&
			(!$match._id || $match._id.$in.some((id) => id.equals(row._id))) &&
			(!$match.$and || $match.$and.every(({ $or }) => $or.some((clause, i) => {
				const { $regex, $options } = Object.values(clause)[0];
				return new RegExp($regex, $options).test([row.key, row.current.title, row.current.content, ''][i]);
			}))));
		return [{ count: [{ total: rows.length }], rows }];
	});
	noHealth(t);
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => undefined);
	t.mock.method(getCache(), 'set', async () => {});
	const ts = getTypesenseClient();
	t.mock.method(ts, 'collections', (collection) => ({
		retrieve: async () => collection ? { fields: [] } : [{ name: memory }],
		update: async () => {},
		documents: () => ({
			search: async ({ filter_by, q }) => {
				if (collection !== 'conversation_store') {
					indexed.push({ collection, filter_by, q });
					return { found: 0, hits: [] };
				}
				historyReads.push(filter_by);
				const row = history.findLast(({ model_id, conversation_id }) => filter_by.includes('`' + model_id + '`') && filter_by.includes('`' + conversation_id + '`'));
				return row ? { found: 1, hits: [{ document: row }] } : { found: 0, hits: [] };
			},
			import: async (rows) => {
				history.push(...rows);
				return rows.map(() => ({ success: true }));
			},
		}),
	}));
	t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
	t.mock.method(ts.multiSearch, 'perform', async ({ searches }, { q, conversation }) => {
		assert.equal(conversation, undefined);
		return { results: searches.map(({ collection, filter_by }) => {
			indexed.push({ collection, filter_by, q });
			const projects = [projectA, projectB].filter((project) => !filter_by?.includes('project_id') || filter_by.includes('`' + project + '`'));
			const documents = collection === notes && q === 'office WiFi network' ? projects.map((project) => ({
				id: String(project), project_id: String(project), title: 'Office WiFi', text_content: project === projectA ? 'Guest-A' : 'Guest-B',
			})) : [];
			return { found: documents.length, hits: documents.map((document) => ({ document })) };
		}) };
	});
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	let intent;
	t.mock.method(global, 'fetch', async (_, { method, body }) => {
		if (method === 'PUT') return Response.json({});
		const { messages, stream } = JSON.parse(body);
		const system = messages[0].content;
		let content;
		if (system.startsWith('You classify')) {
			classifications.push(messages[1].content);
			content = JSON.stringify(intent);
		} else {
			const records = system.split('\n\nCONTEXT:\n')[1].split('\n\n').filter(Boolean).map(JSON.parse);
			content = records.map(({ excerpt }) => excerpt).join(', ') || 'No current choice is available.';
		}
		const choice = stream ? { delta: { content } } : { message: { content } };
		const payload = { choices: [{ ...choice, finish_reason: 'stop' }] };
		return stream ? new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n') : Response.json(payload);
	});

	async function send(query, classified, options) {
		intent = classified;
		const result = await transport({ hostId, userId, query, includeEmails: false, ...options });
		const answer = result.stream ? (await Array.fromAsync(result.stream)).join('') : result.answer;
		return { ...(result.metadata || result), answer };
	}
	const start = () => send('What is the release day?', { intent: 'conversation', query: 'release day' }, { projectId: String(projectA) });
	return { send, start, projectA, projectB, userId, releases, history, historyReads, indexed, classifications };
}

for (const transport of [processChat, processChatStream]) {
	test(transport.name + ' retrieves an unrelated note after an active or revoked decision', async (t) => {
		const { send, start, projectA, releases, history, historyReads, classifications } = fixture(t, transport);
		const answers = [];
		const checked = [];
		for (const revoked of [false, true]) {
			const query = revoked ? 'What is the office WiFi network?' : 'What is the office WiFi network still called?';
			const first = await start();
			assert.equal(first.answer, 'Tuesday');
			const last = history.at(-1);
			const body = JSON.parse(last.message);
			const topic = 'release day ' + 'x'.repeat(400);
			body.decisionContext.filters.query = topic;
			last.message = JSON.stringify({ ...body, response: 'Previous private answer: Tuesday' });
			if (revoked) releases[0].current = null;

			const count = historyReads.length;
			const next = await send(query, { intent: 'conversation', query: 'office WiFi network', topic_relation: 'new' }, { conversationId: first.conversationId });
			answers.push(next.answer);
			checked.push({ next, first, reads: historyReads.length - count, classification: classifications.at(-1), query, topic });
		}
		assert.deepEqual(answers, ['Office WiFi: Guest-A', 'Office WiFi: Guest-A']);
		for (const { next, first, reads, classification, query, topic } of checked) {
			assert.deepEqual(next.results.map(({ project_id }) => project_id), [String(projectA)]);
			assert.equal(next.conversationId, first.conversationId);
			assert.equal(reads, 1);
			assert.deepEqual(JSON.parse(classification), { query, priorTopic: topic.slice(0, 200) });
		}
	});

	test(transport.name + ' scopes retrieval before dispatch after a revoked choice', async (t) => {
		const { send, start, projectA, projectB, userId, releases, indexed, historyReads, classifications } = fixture(t, transport);
		const first = await start();
		assert.equal(first.answer, 'Tuesday');
		releases[0].current = null;
		const thread = { conversationId: first.conversationId };
		const before = indexed.length;
		const rephraseReads = [];
		for (const [query, topic] of [['Shipping date please', 'shipping date'], ['And now?', '']]) {
			const count = historyReads.length;
			const result = await send(query, { intent: 'conversation', query: topic, topic_relation: 'follow_up' }, thread);
			assert.equal(result.answer, 'No current choice is available.');
			assert.deepEqual(result.results, []);
			assert.equal(result.conversationId, thread.conversationId);
			rephraseReads.push(historyReads.length - count);
		}
		assert.equal(indexed.length, before);

		const count = historyReads.length;
		const search = await send('release', { intent: 'search', query: 'release', topic_relation: 'new' }, thread);
		const searchReadCount = historyReads.length - count;
		const classificationCount = classifications.length;
		const exact = await send('release type:memory', null, thread);
		assert.deepEqual([search, exact].map(({ results }) => results.map(({ excerpt }) => excerpt)), [[], []]);
		assert.equal(search.searchFilters.project_id, String(projectA));
		assert.equal(exact.searchFilters.project_id, String(projectA));
		assert.equal(searchReadCount, 1);
		assert.deepEqual(rephraseReads, [1, 1]);
		assert.equal(historyReads.length, count + 2);
		assert.equal(classifications.length, classificationCount);
		assert.match(historyReads.at(-1), new RegExp(userId));

		const analysis = await send('Analyze the office WiFi network', { intent: 'analysis', query: 'office WiFi network', topic_relation: 'new' }, thread);
		assert.equal(analysis.answer, 'Office WiFi: Guest-A');
		assert.equal(historyReads.length, count + 3);
		assert.deepEqual(analysis.results.map(({ project_id }) => project_id), [String(projectA)]);
		assert.ok(indexed.every(({ filter_by }) => filter_by?.includes('project_id:=`' + projectA + '`')));

		const switched = await send('release type:memory', null, { ...thread, projectId: String(projectB) });
		assert.deepEqual(switched.results.map(({ excerpt }) => excerpt), ['Wednesday']);
		const foreign = await send('release type:memory', null, { ...thread, userId: String(oid()) });
		assert.equal(foreign.searchFilters.project_id, '');
		assert.deepEqual(foreign.results.map(({ excerpt }) => excerpt), ['Wednesday']);
	});
}

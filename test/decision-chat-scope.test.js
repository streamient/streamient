import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import config from '../config.js';
import { Note } from '../model/note.js';
import { Decision } from '../model/decision.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient } from '../modules/typesense.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';

const oid = () => new mongoose.Types.ObjectId();

function fixture(t, transport) {
	const hostId = 'decision-chat-scope';
	const userId = String(oid());
	const projectA = String(oid());
	const projectB = String(oid());
	const decision = (project, content) => ({
		_id: oid(), project: new mongoose.Types.ObjectId(project), key: 'release-day', version: 1, updatedAt: new Date(),
		current: { title: 'Release day and shipping date', content, tags: [] },
	});
	const release = decision(projectA, 'Tuesday');
	const otherRelease = decision(projectB, 'Wednesday');
	const wifi = { id: String(oid()), project_id: projectA, title: 'Office WiFi', text_content: 'Connect to Guest-A.' };
	const otherWifi = { ...wifi, id: String(oid()), project_id: projectB, text_content: 'Connect to Guest-B.' };
	const history = [];
	const lookups = [];
	const searches = [];
	t.mock.method(Decision, 'aggregate', async ([{ $match }]) => {
		assert.equal($match.host_id, hostId);
		lookups.push(String($match.project || ''));
		const rows = [release, otherRelease].filter((row) => row.current &&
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
	t.mock.method(ts, 'collections', () => ({
		retrieve: async () => ({ fields: [] }),
		update: async () => {},
		documents: () => ({
			search: async ({ filter_by }) => {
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
	t.mock.method(ts.multiSearch, 'perform', async ({ searches: requests }, params) => {
		assert.equal(params.conversation, undefined);
		searches.push({ requests, query: params.q });
		return { results: requests.map(({ collection, filter_by }) => {
			const hits = collection === buildCollectionName('notes', hostId) && params.q === 'office WiFi network'
				? [wifi, otherWifi].filter(({ project_id }) => !filter_by?.includes('project_id') || filter_by.includes('`' + project_id + '`')).map((document) => ({ document })) : [];
			return { found: hits.length, hits };
		}) };
	});

	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	let topic;
	const contexts = [];
	t.mock.method(global, 'fetch', async (url, { method, body }) => {
		if (method === 'PUT') return Response.json({});
		assert.match(url, /\/chat\/completions$/);
		const { messages, stream } = JSON.parse(body);
		const system = messages[0].content;
		const context = system.split('\n\nCONTEXT:\n')[1];
		let content = JSON.stringify({ intent: 'conversation', query: topic });
		if (!system.startsWith('You classify')) {
			assert.equal(messages.length, 2);
			const records = context.split('\n\n').filter(Boolean).map(JSON.parse);
			contexts.push(records);
			content = records[0]?.excerpt || 'No current choice is available.';
		}
		const choice = stream ? { delta: { content } } : { message: { content } };
		const payload = { choices: [{ ...choice, finish_reason: 'stop' }] };
		return stream ? new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n') : Response.json(payload);
	});

	async function send(query, classifiedTopic, options) {
		topic = classifiedTopic;
		const result = await transport({ hostId, userId, query, includeEmails: false, ...options });
		const answer = result.stream ? (await Array.fromAsync(result.stream)).join('') : result.answer;
		const { results, conversationId } = result.metadata || result;
		return { answer, results, conversationId };
	}
	return { send, projectA, projectB, release, wifi, contexts, searches, lookups };
}

for (const transport of [processChat, processChatStream]) {
	test(transport.name + ' uses scoped note context on a new topic after a decision', async (t) => {
		const { send, projectA, projectB, wifi, contexts, searches } = fixture(t, transport);
		const first = await send('What is the release day?', 'release day', { projectId: projectA });
		assert.equal(first.answer, 'Tuesday');
		const followUp = { conversationId: first.conversationId };
		const answer = await send('What is the office WiFi network?', 'office WiFi network', followUp);
		assert.equal(answer.conversationId, first.conversationId);
		assert.equal(answer.answer, 'Office WiFi: Connect to Guest-A.');
		assert.deepEqual(answer.results.map(({ id }) => id), [wifi.id]);
		assert.deepEqual(contexts.at(-1), [{ type: 'notes', excerpt: 'Office WiFi: Connect to Guest-A.' }]);
		assert.equal(searches.at(-1).query, 'office WiFi network');
		assert.ok(searches.at(-1).requests.every(({ filter_by }) => filter_by.includes('project_id:=`' + projectA + '`')));
		assert.deepEqual((await send('And now?', '', followUp)).results, []);
		assert.equal((await send('What is the release day?', 'release day', followUp)).answer, 'Tuesday');
		assert.equal((await send('What is the release day?', 'release day', { ...followUp, projectId: projectB })).answer, 'Wednesday');
		assert.equal((await send('What is the release day?', 'release day', followUp)).answer, 'Wednesday');
	});

	test(transport.name + ' retains project scope through revoked and topicless turns', async (t) => {
		const { send, projectA, release, contexts, searches, lookups } = fixture(t, transport);
		const first = await send('What is the release day?', 'release day', { projectId: projectA });
		assert.equal(first.answer, 'Tuesday');
		release.current = null;
		const followUp = { conversationId: first.conversationId };
		for (const [query, topic] of [['Shipping date please', 'shipping date'], ['And now?', ''], ['What is the release day?', 'release day']]) {
			const answer = await send(query, topic, followUp);
			assert.equal(answer.conversationId, first.conversationId);
			assert.equal(answer.answer, 'No current choice is available.');
			assert.deepEqual(answer.results, []);
			assert.deepEqual(contexts.at(-1), []);
		}
		assert.equal(searches.length, 1);
		assert.ok(lookups.every((project) => project === projectA));
	});
}

for (const transport of [processChat, processChatStream]) {
	test(transport.name + ' keeps live decision scopes even when no other records are returned', async (t) => {
		const { send, projectA, release, contexts } = fixture(t, transport);
		const lookup = t.mock.method(Note, 'aggregate', async ([{ $match }, { $group }]) => {
			assert.equal($match.host_id, 'decision-chat-scope');
			assert.deepEqual($match.in_trash, { $ne: true });
			assert.equal($match['health.role'], 'scoped');
			assert.deepEqual($match.$expr, { $eq: ['$updatedAt', '$health.version'] });
			assert.deepEqual($group, { _id: '$health.decision', scopes: { $addToSet: '$health.decisionScope' } });
			const match = $match.$or[0];
			assert.deepEqual(match, { project: release.project, 'health.decision': release._id, 'health.peer': release._id, 'health.decisionVersion': release.version, 'health.peerVersion': release.updatedAt });
			return match['health.decisionVersion'] === 1 ? [{ _id: release._id, scopes: ['Published plan'] }] : [];
		});
		const first = await send('When do we release?', 'release day', { projectId: projectA });
		assert.equal(first.results.length, 1);
		assert.match(first.results[0].title, /^\[Scope · Published plan\]/);
		const thread = { conversationId: first.conversationId };
		await send('Is that still true?', '', thread);
		assert.match(contexts.at(-1)[0].title, /^\[Scope · Published plan\]/);
		release.version++;
		release.updatedAt = new Date(+release.updatedAt + 1);
		await send('And now?', '', thread);
		assert.equal(contexts.at(-1)[0].title, release.current.title);
		assert.equal(lookup.mock.callCount(), 3);
	});

	test(transport.name + ' repeats the live topic on ordinary follow-ups when a different record was merged', async (t) => {
		const { send, projectA, projectB, wifi, searches } = fixture(t, transport);
		t.mock.method(Note, 'aggregate', async ([, stage]) => stage.$limit ? [{ _id: oid() }] : []);
		for (const projectId of [projectA, undefined]) {
			wifi.text_content = 'Connect to Guest-A.';
			const first = await send('What is the office WiFi?', 'office WiFi network', { projectId });
			assert.match(first.answer, /Guest-A/);
			wifi.text_content = 'Connect to the new network.';
			const thread = { conversationId: first.conversationId };
			const next = await send('Tell me more', '', thread);
			assert.match(next.answer, /new network/);
			assert.equal(searches.at(-1).query, 'office WiFi network');
			assert.deepEqual(next.results.map((r) => r.project_id), projectId ? [projectA] : [projectA, projectB]);
			assert.equal((await send('And now?', '', { ...thread, projectId: projectB })).results.length, 0);
		}
	});
}

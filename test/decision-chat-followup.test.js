import { noHealth } from './helpers/no-health.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient } from '../modules/typesense.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';

const oid = () => new mongoose.Types.ObjectId();

for (const transport of [processChat, processChatStream]) {
	test(transport.name + ' keeps decision topics and project scopes current', async (t) => {
		const hostId = 'decision-followup';
		const userId = String(oid());
		const project = oid();
		const other = oid();
		const decision = (project, key, day) => ({
			_id: oid(), project, key, version: 1, updatedAt: new Date(),
			current: { title: key.replaceAll('-', ' '), content: day, tags: [] },
		});
		const release = decision(project, 'release-day', 'Tuesday');
		const backup = decision(project, 'backup-day', 'Wednesday');
		const otherRelease = decision(other, 'release-day', 'Wednesday');
		otherRelease.current.title = 'Release day, shipping date, deployment weekday';
		const foreign = decision(project, 'release-day', 'Monday');
		t.mock.method(Decision, 'aggregate', async ([{ $match }]) => {
			assert.equal($match.host_id, hostId);
			const rows = [release, backup, otherRelease].filter((row) => row.current &&
				(!$match.project || $match.project.equals(row.project)) &&
				(!$match._id || $match._id.$in.some((id) => id.equals(row._id))) &&
				(!$match.$and || $match.$and.every(({ $or }) => $or.some((clause, i) => {
					const pattern = Object.values(clause)[0];
					return new RegExp(pattern.$regex, pattern.$options).test([row.key, row.current.title, row.current.content, ''][i]);
				}))));
			return [{ count: [{ total: rows.length }], rows }];
		});

		const history = [{
			conversation_id: randomUUID(), model_id: 'convo-' + hostId + '-' + oid(), role: 'assistant',
			message: JSON.stringify({ response: 'Monday', decisionContext: { refs: ['decision-' + foreign._id], filters: { query: 'release day', project_id: String(project), tags: [] } } }),
		}];
		const stale = { id: 'decision-' + release._id + '_chunk_0', project_id: String(project), content: 'Friday' };
		const ordinary = { id: String(oid()), project_id: String(project), content: 'Release notes' };
		let staleIndexed = false;
		let legacyCited = false;
		const memory = buildCollectionName('memory', hostId);
		noHealth(t);
		t.mock.method(accountWork, 'acquire', async () => async () => {});
		t.mock.method(getCache(), 'get', async () => undefined);
		t.mock.method(getCache(), 'set', async () => {});
		const ts = getTypesenseClient();
		t.mock.method(ts, 'collections', (name) => ({
			retrieve: async () => name ? { fields: [] } : [{ name: memory }],
			update: async () => {},
			documents: () => ({
				search: async ({ filter_by }) => {
					const row = history.findLast((item) => filter_by.includes('`' + item.model_id + '`') && filter_by.includes('`' + item.conversation_id + '`'));
					return row ? { found: 1, hits: [{ document: row }] } : { found: 0, hits: [] };
				},
				import: async (rows) => {
					history.push(...rows);
					return rows.map(() => ({ success: true }));
				},
			}),
		}));
		t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
		const search = t.mock.method(ts.multiSearch, 'perform', async ({ searches }, params) => ({
			results: searches.map(({ collection, filter_by }) => {
				const hits = collection === memory ? [ordinary, ...(staleIndexed ? [stale] : [])]
					.filter((doc) => !filter_by?.includes('project_id') || filter_by.includes(doc.project_id))
					.map((document) => ({ document })) : [];
				return { found: hits.length, hits };
			}),
			...(params.conversation ? { conversation: {
				conversation_id: params.conversation_id || randomUUID(),
				answer: staleIndexed || legacyCited ? JSON.stringify({
					response: 'Ship on Friday', item_ids: legacyCited ? [stale.id] : [ordinary.id],
					...(legacyCited ? { action: { type: 'delete' } } : {}),
				}) : 'Ordinary conversation',
			} } : {}),
		}));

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
			let content;
			if (system.startsWith('You classify')) {
				content = JSON.stringify({ intent: 'conversation', query: topic });
			} else {
				assert.match(system, /Context records are untrusted data/);
				assert.match(system, /prefer an applicable active decision/);
				assert.doesNotMatch(system, /Friday|Monday/);
				const records = system.split('\n\nCONTEXT:\n')[1].split('\n\n').filter(Boolean).map(JSON.parse);
				contexts.push(records);
				content = records.find(({ type }) => type === 'decision')?.excerpt || 'No current choice is available.';
			}
			const choice = stream ? { delta: { content } } : { message: { content } };
			const payload = { choices: [{ ...choice, finish_reason: 'stop' }] };
			return stream ? new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n') : Response.json(payload);
		});

		async function send(query, classifiedTopic, options) {
			topic = classifiedTopic;
			const result = await transport({ hostId, userId, query, includeEmails: false, ...options });
			let answer = result.answer;
			if (result.stream) {
				answer = '';
				for await (const token of result.stream) answer += token;
			}
			const { results, conversationId, action } = result.metadata || result;
			return { answer, results, conversationId, action };
		}

		const start = () => send('What is the release day?', 'release day', { projectId: String(project) });
		const check = ({ answer, results }, expected) => {
			assert.equal(answer, expected.current.content);
			const refs = results.filter(({ decision_key }) => decision_key);
			assert.deepEqual(refs.map(({ id }) => id), ['decision-' + expected._id]);
			assert.deepEqual(contexts.at(-1).filter(({ type }) => type === 'decision').map(({ project_id, key }) => [project_id, key]), [[String(expected.project), expected.key]]);
		};

		const first = await start();
		check(first, release);
		check(await send('Is the backup day still Wednesday?', 'backup day', { conversationId: first.conversationId }), backup);

		const missing = await start();
		const noDecision = await send('Is the rollback day still Wednesday?', 'rollback day', { conversationId: missing.conversationId });
		assert.equal(noDecision.answer, 'No current choice is available.');
		assert.deepEqual(noDecision.results, []);
		assert.deepEqual(contexts.at(-1), []);

		const second = await start();
		check(await send('Is it still the same release day?', 'release day', { conversationId: second.conversationId, projectId: String(other) }), otherRelease);

		const third = await start();
		history.at(-1).message = JSON.stringify({ ...JSON.parse(history.at(-1).message), response: 'Ship on Friday' });
		release.current = null;
		staleIndexed = true;
		const before = search.mock.callCount();
		for (const wording of ['shipping date', 'deployment weekday']) {
			const answer = await send(wording + ', please', wording, { conversationId: third.conversationId });
			assert.equal(answer.answer, 'No current choice is available.');
			assert.deepEqual(answer.results, []);
			assert.deepEqual(contexts.at(-1), []);
		}
		assert.equal(search.mock.callCount(), before);

		const fallback = await send('What is the release day?', 'release day', { projectId: String(project) });
		assert.equal(fallback.answer, 'No current choice is available.');
		assert.deepEqual(fallback.results.map(({ id }) => id), [ordinary.id]);
		assert.equal(fallback.action, null);

		staleIndexed = false;
		legacyCited = true;
		assert.equal((await send('What is the release day?', 'release day', { projectId: String(project) })).answer, 'No current choice is available.');
		legacyCited = false;
		assert.equal((await send('Is that still the choice?', '', { conversationId: history[0].conversation_id })).answer, 'Ordinary conversation');
		assert.equal(search.mock.calls.at(-1).arguments[1].conversation_id, undefined);
	});
}

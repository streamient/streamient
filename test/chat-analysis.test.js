import { noHealth } from './helpers/no-health.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import config from '../config.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { getTypesenseClient, getConversationMessages } from '../modules/typesense.js';
import { Decision } from '../model/decision.js';
import { aiChatSearch, processChat, processChatStream } from '../services/ai_chat_service.js';

const args = { hostId: 'host', userId: 'user', projectId: '507f1f77bcf86cd799439011', query: 'Analyze my tax emails' };

function fixture(t) {
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', nlSearchProvider: 'openai', chatProvider: 'openai', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	noHealth(t);
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(getCache(), 'get', async () => null);
	t.mock.method(getCache(), 'set', async () => {});
	const state = { intent: { intent: 'analysis', query: 'tax', types: ['emails'] }, prompts: [], searches: [], rows: [], answer: 'Tax analysis', finish: 'stop' };
	const ts = getTypesenseClient();
	t.mock.method(ts, 'conversations', () => ({ models: () => ({ retrieve: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }) }) }));
	t.mock.method(ts, 'collections', (name) => ({
		retrieve: async () => ({ fields: [] }),
		update: async () => {},
		documents: () => ({
			search: async ({ filter_by, per_page }) => {
				assert.equal(name, 'conversation_store');
				assert.match(filter_by, /model_id:=\[`convo-host-user`,`convo-host-user-email`\]/);
				const rows = state.rows.filter((row) => filter_by.includes(row.conversation_id)).reverse();
				return { found: rows.length, hits: rows.slice(0, per_page).map((document) => ({ document })) };
			},
			import: async (pair) => {
				assert.equal(name, 'conversation_store');
				if (state.missingStore) {
					state.missingStore = false;
					throw Object.assign(new Error('Collection not found'), { httpStatus: 404 });
				}
				state.rows.push(...pair);
				return state.partial ? [{ success: true }] : pair.map(() => ({ success: true }));
			},
			delete: async ({ filter_by }) => {
				state.rows = state.rows.filter((row) => !filter_by.includes(row.id));
			},
		}),
	}));
	t.mock.method(ts.multiSearch, 'perform', async ({ searches }, params) => {
		state.searches.push({ searches, params });
		const records = {
			emails: { subject: 'Invoice', attachment_text_content: 'Tax due: $123' + 'x'.repeat(1000), ...state.email },
			notes: { title: 'Unrelated note', text_content: 'Different record' },
			vault_files: { title: 'Plan', path: 'Finance/plan.md', text_content: 'Outlook' },
		};
		const results = searches.map(({ collection }) => {
			const type = Object.keys(records).find((key) => collection.endsWith(key + '_host'));
			return type ? { found: 1, hits: [{ document: { id: type, ...records[type] } }] } : { found: 0, hits: [] };
		});
		return { results, conversation: { answer: state.answer, conversation_id: params.conversation_id || randomUUID() } };
	});
	t.mock.method(global, 'fetch', async (_, options) => {
		if (options.method === 'PUT') return Response.json({});
		const { messages, stream } = JSON.parse(options.body);
		const classify = messages[0].content.startsWith('You classify');
		if (!classify) state.prompts.push(messages);
		if (stream) {
			const parts = [{ delta: { content: 'Tax ' } }, { delta: { content: 'analysis' }, finish_reason: state.finish }];
			return new Response(parts.map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join(''));
		}
		return Response.json({ choices: [{ finish_reason: classify ? 'stop' : state.finish, message: { content: classify ? JSON.stringify(state.intent) : state.answer } }] });
	});
	return state;
}

for (const streaming of [false, true]) {
	test('analysis scopes retrieval, generates one answer and saves the complete turn, streaming=' + streaming, async (t) => {
		const state = fixture(t);
		const response = streaming ? await processChatStream(args) : await processChat(args);
		const { results, conversationId } = response.metadata || response;
		assert.deepEqual(results.map((item) => item._type), ['emails']);
		assert.equal(state.searches.length, 1);
		const { searches, params } = state.searches[0];
		assert.equal(searches.length, 1);
		assert.match(searches[0].collection, /emails_host$/);
		assert.match(searches[0].filter_by, /project_id:=`507f1f77bcf86cd799439011`/);
		assert.match(searches[0].filter_by, /in_trash:=false/);
		assert.equal(params.q, 'tax');
		assert.equal(params.conversation, undefined);
		assert.equal(state.prompts.length, 1);
		const context = state.prompts[0][0].content;
		assert.match(context, /Invoice: Attachment: Tax due: \$123/);
		assert.doesNotMatch(context, /Unrelated note|x{501}/);
		assert.equal(state.prompts[0][1].content, args.query);
		if (streaming) assert.equal(state.rows.length, 0);
		const answer = streaming ? (await Array.fromAsync(response.stream)).join('') : response.answer;
		assert.equal(answer, state.answer);
		assert.equal(state.rows.length, 2);
		assert.ok(state.rows.every((row) => row.model_id === 'convo-host-user' && row.conversation_id === conversationId));
		const history = await getConversationMessages('host', 'user', conversationId);
		assert.deepEqual(history.map(({ role, message }) => [role, message]), [['user', args.query], ['assistant', answer]]);
		state.intent = { intent: 'conversation' };
		state.answer = 'Example\n```js\nconst total = 123;\n```';
		const followup = await processChat({ ...args, query: 'Explain that', conversationId });
		assert.equal(state.searches.at(-1).params.conversation_id, conversationId);
		assert.equal(followup.answer, state.answer);
	});
}

test('analysis respects exact tags, disabled email, vault paths and conversation ownership', async (t) => {
	const state = fixture(t);
	const foreignId = randomUUID();
	state.intent = { intent: 'analysis', types: ['notes', 'emails'], query: '', tags: ['qa', 'red'] };
	const first = await processChat({ ...args, conversationId: foreignId });
	assert.notEqual(first.conversationId, foreignId);
	assert.equal(state.searches[0].params.q, '*');
	assert.notEqual(state.searches[0].searches[0].query_by, 'embedding');
	assert.equal(state.searches[0].searches.length, 1);
	assert.match(state.searches[0].searches[0].filter_by, /tags:=`qa` && tags:=`red`/);
	state.intent = { intent: 'analysis', types: ['vault_files', 'emails'], query: 'plan' };
	const next = await processChat({ ...args, includeEmails: false, conversationId: first.conversationId });
	assert.equal(next.conversationId, first.conversationId);
	assert.deepEqual(next.results.map((row) => row._type), ['vault_files']);
	assert.match(state.prompts[1][0].content, /Finance\/plan.md/);
	state.intent.types = ['emails'];
	assert.deepEqual((await processChat({ ...args, includeEmails: false })).results, []);
	assert.equal(state.searches.length, 2);
	state.intent.types = ['unsupported'];
	await assert.rejects(processChat(args), { status: 400 });
	assert.equal(state.searches.length, 2);
});

test('mixed email records preserve both excerpts and recover a lost store without regenerating', async (t) => {
	const state = fixture(t);
	state.email = { text_content: 'Body evidence ' + 'b'.repeat(1000), match_field: 'attachment_text_content' };
	state.missingStore = true;
	await processChat(args);
	assert.equal(state.prompts.length, 1);
	assert.equal(state.rows.length, 2);
	const context = state.prompts[0][0].content;
	assert.match(context, /Invoice: Attachment: Tax due: .*Body evidence/);
	assert.doesNotMatch(context, /x{250}|b{250}/);
	state.email.match_field = 'text_content';
	await processChat(args);
	assert.match(state.prompts[1][0].content, /Invoice: Body evidence .*Attachment: Tax due:/);
});

test('legacy chat includes vault paths and matching attachments using the analysis context format', async (t) => {
	const state = fixture(t);
	t.mock.method(Decision, 'aggregate', async () => [{ count: [], rows: [] }]);
	state.email = { text_content: 'Body evidence ' + 'b'.repeat(1000), match_field: 'attachment_text_content' };
	await aiChatSearch(args.hostId, args.query);
	const context = state.prompts[0][0].content;
	assert.match(context, /Plan \(Finance\/plan.md\): Outlook/);
	assert.match(context, /Invoice: Attachment: Tax due: .*Body evidence/);
	assert.doesNotMatch(context, /x{250}|b{250}/);
	await aiChatSearch(args.hostId, args.query, { includeEmails: false });
	assert.doesNotMatch(state.prompts[1][0].content, /Invoice|Tax due/);
});

test('conversation fallback preserves standalone code and parses fenced response envelopes', async (t) => {
	const state = fixture(t);
	state.intent = { intent: 'conversation' };
	state.answer = '```js\nconst value = 42;\n```';
	assert.equal((await processChat(args)).answer, state.answer);
	state.answer = '```json\n{"response":"Done"}\n```';
	assert.equal((await processChat(args)).answer, 'Done');
});

test('failed, interrupted or abandoned analysis cannot leave a partial history pair', async (t) => {
	const state = fixture(t);
	const { stream } = await processChatStream(args);
	await stream.next();
	await stream.return();
	state.finish = 'length';
	await assert.rejects(Array.fromAsync((await processChatStream(args)).stream), /stopped before completion/);
	await assert.rejects(processChat(args), /stopped before completion/);
	assert.equal(state.rows.length, 0);
	state.finish = 'stop';
	state.partial = true;
	await assert.rejects(processChat(args), /Incomplete Typesense conversation write/);
	assert.equal(state.rows.length, 0);
});

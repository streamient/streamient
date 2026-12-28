import { Note } from '../model/note.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Typesense from 'typesense';
import { runAiWorkflow } from '../services/byo_ai_service.js';
import { AiUsage } from '../model/ai_usage.js';
import { Decision } from '../model/decision.js';
import config from '../config.js';
import { getCache, getMongoCoordinator } from '../modules/cache.js';
import { encrypt } from '../modules/encryption.js';
import mongoose from '../model/mongoose.js';
import { accountWork } from '../modules/tenancy.js';

const host = 'host';
const user = 'user';
const id = randomUUID();
const models = 'model_id:=[`convo-host-user`,`convo-host-user-email`]';
const empty = { hits: [], found: 0 };

function mockModelLock(t) {
	const db = mongoose.connection.db;
	mongoose.connection.db = { collection: () => ({}) };
	const coordinator = getMongoCoordinator();
	mongoose.connection.db = db;
	const waiting = Promise.withResolvers();
	const locks = new Map();
	t.mock.method(coordinator, 'acquireLock', async (key, { ttlMs }) => {
		if (locks.has(key)) {
			waiting.resolve();
			return null;
		}
		const lock = { key, expiresAt: new Date(Date.now() + ttlMs) };
		locks.set(key, lock);
		return lock;
	});
	t.mock.method(coordinator, 'releaseLock', async (lock) => {
		assert.equal(locks.get(lock.key), lock);
		locks.delete(lock.key);
	});
	return { waiting, locks };
}

async function fixture(t, { search, remove, perform, model } = {}) {
	t.mock.method(Note, 'distinct', async () => []);
	t.mock.method(Decision, 'aggregate', async () => []);
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const original = Typesense.Client;
	Typesense.Client = class {
		configuration = { nodes: [{ protocol: 'http', host: 'test', port: 123 }] };
		collections() {
			return { retrieve: async () => ({ fields: [] }), update: async () => {}, documents: () => ({ search, delete: remove }) };
		}
		conversations() { return { models: () => ({ retrieve: model }) }; }
		multiSearch = { perform };
	};
	t.after(() => { Typesense.Client = original; });
	return import(`../modules/typesense.js?chat=${randomUUID()}`);
}

test('recent chats skip very long threads, use the opening question and preserve latest activity', async (t) => {
	const older = randomUUID();
	const queries = [];
	const ts = await fixture(t, {
		search: async (params) => {
			queries.push(params);
			assert.equal(params.sort_by, 'timestamp:desc,_seq_id:desc');
			assert.equal(params.include_fields, 'conversation_id,timestamp');
			if (queries.length === 1) {
				assert.equal(params.filter_by, models);
				return { hits: Array.from({ length: 250 }, (_, i) => ({ document: { conversation_id: id, timestamp: 1000 - i } })), found: 999 };
			}
			assert.equal(params.filter_by, models + ' && conversation_id:!=[`' + id + '`]');
			return { hits: [{ document: { conversation_id: older, timestamp: 1 } }], found: 1 };
		},
		perform: async ({ searches }) => {
			queries.push(searches);
			assert.equal(searches.length, 2);
			return { results: searches.map((search, index) => {
				assert.equal(search.collection, 'conversation_store');
				assert.equal(search.filter_by, 'conversation_id:=`' + [id, older][index] + '` && ' + models);
				assert.equal(search.sort_by, 'timestamp:asc,_seq_id:asc');
				assert.equal(search.per_page, 2);
				return { hits: [{ document: { role: 'user', message: index ? 'Older chat' : 'Opening question' } }, { document: { role: 'assistant', message: 'Answer' } }], found: index ? 2 : 998 };
			}) };
		},
	});
	assert.deepEqual(await ts.listConversations(host, user, { limit: 2 }), [
		{ conversation_id: id, timestamp: 1000, title: 'Opening question' },
		{ conversation_id: older, timestamp: 1, title: 'Older chat' },
	]);
	assert.equal(queries.length, 3);
});

test('message pages start at the newest pair, retain order on ties and expose stable IDs', async (t) => {
	const rows = Array.from({ length: 202 }, (_, i) => ({ document: {
		id: String(i), timestamp: Math.floor(i / 2), role: i % 2 ? 'assistant' : 'user', message: i % 2 ? JSON.stringify({ response: 'Answer ' + i }) : 'Question ' + i,
	} })).reverse();
	const ts = await fixture(t, { search: async ({ filter_by, page, per_page, sort_by }) => {
		assert.equal(filter_by, 'conversation_id:=`' + id + '` && ' + models);
		assert.equal(sort_by, 'timestamp:desc,_seq_id:desc');
		assert.equal(per_page, 200);
		return { hits: rows.slice((page - 1) * per_page, page * per_page), found: rows.length };
	} });
	const latest = await ts.getConversationPage(host, user, id);
	assert.equal(latest.has_more, true);
	assert.equal(latest.messages.length, 200);
	assert.equal(latest.messages[0].id, '2');
	assert.deepEqual(latest.messages.at(-1), { id: '201', role: 'assistant', message: 'Answer 201', timestamp: 100 });
	assert.deepEqual((await ts.getConversationMessages(host, user, id)).at(-1), { role: 'assistant', message: 'Answer 201', timestamp: 100 });
	const older = await ts.getConversationPage(host, user, id, { page: 2 });
	assert.deepEqual(older.messages.map(({ id }) => id), ['0', '1']);
	assert.equal(older.has_more, false);
	await assert.rejects(ts.getConversationPage(host, user, id, { page: 0 }), { status: 400 });
});

test('failed reads, incomplete title collections and missing deletion acknowledgements reject', async (t) => {
	let response;
	const ts = await fixture(t, {
		search: async () => response,
		perform: async () => ({ results: [] }),
		remove: async () => response,
	});
	for (response of [{ error: 'bad read', code: 400 }, { ...empty, partial: true }, { ...empty, search_cutoff: true }, { hits: [], found: 1 }, {}]) {
		await assert.rejects(ts.getConversationPage(host, user, id));
		await assert.rejects(ts.listConversations(host, user));
	}
	response = { hits: [{ document: { conversation_id: id, timestamp: 1 } }], found: 1 };
	await assert.rejects(ts.listConversations(host, user), /incomplete response/);
	await assert.rejects(ts.deleteConversation(host, user, id), /Incomplete/);
	response = { num_deleted: 0 };
	assert.deepEqual(await ts.deleteConversation(host, user, id), response);
});

test('transient delete errors propagate and an open circuit rejects reads and writes', async (t) => {
	let calls = 0;
	const ts = await fixture(t, { remove: async () => { calls++; throw Object.assign(new Error('offline'), { httpStatus: 503 }); } });
	await assert.rejects(ts.deleteConversation(host, user, id), /offline/);
	assert.equal(calls, 3);
	for (const request of [() => ts.deleteConversation(host, user, id), () => ts.getConversationPage(host, user, id), () => ts.listConversations(host, user), () => ts.quickSearch(host, 'test')]) {
		await assert.rejects(request(), { code: 'TS_CIRCUIT_OPEN' });
	}
	assert.equal(calls, 3);
});

test('quick search distinguishes empty hits from partial collections, including legacy retries', async (t) => {
	let response;
	const ts = await fixture(t, { perform: async ({ searches }) => {
		if (searches[0].group_by) return { results: [{ error: 'missing source_id', code: 400 }, empty] };
		return response;
	} });
	const search = () => ts.quickSearch(host, 'test', { types: ['notes', 'urls'] });
	for (response of [{ results: [] }, { results: [{ error: 'unavailable', code: 403 }] }, { results: [{ ...empty, search_cutoff: true }] }, { results: [{ hits: [], found: 1 }] }]) {
		await assert.rejects(search());
	}
	response = { results: [empty] };
	assert.deepEqual(await search(), { notes: empty, urls: empty });
});

test('cached model repair rechecks history, ignores both signatures and retries only once', async (t) => {
	const stored = new Map();
	t.mock.method(getCache(), 'get', async (key) => stored.get(key));
	t.mock.method(getCache(), 'set', async (key, value) => stored.set(key, value));
	const { isHosted, llm } = config;
	config.isHosted = false;
	config.llm = { ...llm, openaiApiKey: 'fixture', tsConversationProvider: 'openai', tsConversationModel: 'fixture' };
	t.after(() => { config.isHosted = isHosted; config.llm = llm; });
	const updates = [];
	t.mock.method(global, 'fetch', async (_, { method, body }) => {
		assert.equal(method, 'PUT');
		updates.push(JSON.parse(body));
		return Response.json({});
	});
	let calls = 0;
	let reads = 0;
	let failure = 'history_collection missing';
	let failedCollection;
	const ts = await fixture(t, {
		model: async () => {
			reads++;
			return { model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 };
		},
		perform: async ({ searches }) => {
			calls++;
			if (failure) throw Object.assign(new Error(failure), { httpStatus: 400 });
			return { results: searches.map((_, i) => i === 1 && failedCollection ? failedCollection : empty), conversation: { answer: 'Answer', conversation_id: id } };
		},
	});
	await ts.ensureConversationModel(host, user);
	await ts.ensureConversationModel(host, user);
	assert.equal(stored.size, 1);
	assert.equal(reads, 1);
	await assert.rejects(ts.conversationSearch(host, user, 'test'), /history_collection/);
	assert.equal(reads, 2);
	assert.equal(calls, 2);
	assert.deepEqual(updates, [{ api_key: 'fixture' }, { history_collection: 'conversation_store', api_key: 'fixture' }]);
	failure = '';
	assert.equal((await ts.conversationSearch(host, user, 'test')).conversation.answer, 'Answer');
	assert.equal(reads, 2);
	stored.set([...stored.keys()][0], 'key changed on another instance');
	await ts.ensureConversationModel(host, user);
	assert.equal(reads, 3);
	assert.deepEqual(updates.at(-1), { api_key: 'fixture' });
	for (failedCollection of [{ error: 'failed', code: 400 }, { ...empty, partial: true }, { hits: [], found: 1 }]) {
		await assert.rejects(ts.conversationSearch(host, user, 'test'));
		await assert.rejects(ts.searchAll(host, 'test', { strict: true }));
		await assert.rejects(ts.quickSearch(host, 'test'));
	}
});

test('hosted Typesense answers without provider metadata count as unpriced calls', async (t) => {
	mockModelLock(t);
	const { llm } = config;
	config.llm = { ...llm, openaiApiKey: 'fixture', googleApiKey: '' };
	t.after(() => { config.llm = llm; });
	t.mock.method(getCache(), 'get', async () => null);
	t.mock.method(getCache(), 'set', async () => {});
	t.mock.method(global, 'fetch', async () => Response.json({}));
	const write = t.mock.method(AiUsage, 'updateOne', async () => {});
	const ts = await fixture(t, {
		model: async () => ({ model_name: 'openai/fixture', history_collection: 'conversation_store', max_bytes: 102400 }),
		perform: async ({ searches }) => ({ results: searches.map(() => empty), conversation: { answer: 'Answer', conversation_id: id } }),
	});
	await runAiWorkflow(host, { plan: 'team' }, null, () => ts.conversationSearch(host, user, 'test'));
	assert.equal(write.mock.callCount(), 1);
	const [key, { $inc }] = write.mock.calls[0].arguments;
	assert.equal(key.host_id, host);
	assert.equal(key.key_source, 'managed');
	assert.equal(key.provider, 'openai');
	assert.equal($inc.unpriced_calls, 1);
});

test('hosted search fails closed when model coordination is unavailable', async (t) => {
	mockModelLock(t);
	getMongoCoordinator().acquireLock.mock.mockImplementation(async () => { throw new Error('coordinator unavailable'); });
	const model = t.mock.fn();
	const perform = t.mock.fn();
	const ts = await fixture(t, { model, perform });
	await assert.rejects(runAiWorkflow(host, { plan: 'team' }, null, () => ts.conversationSearch(host, user, 'test')), /coordinator unavailable/);
	assert.equal(model.mock.callCount(), 0);
	assert.equal(perform.mock.callCount(), 0);
});

test('a create conflict must install the selected key before search and a failed repair cannot be cached', async (t) => {
	const { locks } = mockModelLock(t);
	const { llm } = config;
	config.llm = { ...llm, openaiApiKey: 'managed-key', googleApiKey: '' };
	t.after(() => { config.llm = llm; });
	const cache = new Map();
	t.mock.method(getCache(), 'get', async (key) => cache.get(key));
	t.mock.method(getCache(), 'set', async (key, value) => cache.set(key, value));
	const write = t.mock.method(AiUsage, 'updateOne', async () => {});
	let key = 'winner-key';
	let repairs = 0;
	t.mock.method(global, 'fetch', async (_, { method, body }) => {
		if (method === 'POST') return new Response(null, { status: 409 });
		assert.equal(method, 'PUT');
		if (++repairs === 1) return new Response('provider repeated managed-key', { status: 400 });
		key = JSON.parse(body).api_key;
		return Response.json({});
	});
	const ts = await fixture(t, {
		model: async () => { throw Object.assign(new Error('missing'), { httpStatus: 404 }); },
		perform: async ({ searches }) => {
			assert.equal(key, 'managed-key');
			return { results: searches.map(() => empty), conversation: { answer: 'Answer', conversation_id: id } };
		},
	});
	const chat = () => runAiWorkflow(host, { plan: 'team' }, null, () => ts.conversationSearch(host, user, 'test'));
	await assert.rejects(chat(), { message: 'Update conversation model failed (400)' });
	assert.equal(write.mock.callCount(), 0);
	assert.equal(locks.size, 0);
	await chat();
	assert.equal(repairs, 2);
	assert.equal(write.mock.calls[0].arguments[0].key_source, 'managed');
});

test('separate nodes cannot swap managed and BYOK credentials during a search', { timeout: 5000 }, async (t) => {
	const { waiting, locks } = mockModelLock(t);
	const { llm, gitEncryptionKey } = config;
	config.gitEncryptionKey = 'x'.repeat(32);
	config.llm = { ...llm, openaiApiKey: 'managed-key', googleApiKey: '', tsConversationProvider: 'openai', tsConversationModel: 'fixture', planModels: { pro: { provider: 'openai', conversation: 'fixture' } } };
	t.after(() => { config.llm = llm; config.gitEncryptionKey = gitEncryptionKey; });
	const byok = { plan: 'free', settings: { byo_ai: { global: { openai_api_key: encrypt('byok-key') } } } };
	const managed = { plan: 'team' };
	// Simulate a dropped cache update after the first successful sync.
	const cache = new Map();
	t.mock.method(getCache(), 'get', async (key) => cache.get(key));
	t.mock.method(getCache(), 'set', async (key, value) => { if (!cache.has(key)) cache.set(key, value); });
	const write = t.mock.method(AiUsage, 'updateOne', async () => {});
	const model = { history_collection: 'conversation_store', max_bytes: 102400 };
	t.mock.method(global, 'fetch', async (_, { method, body }) => {
		assert.equal(method, 'PUT');
		Object.assign(model, JSON.parse(body));
		return Response.json({});
	});
	const started = Promise.withResolvers();
	const first = await fixture(t, {
		model: async () => ({ ...model }),
		perform: async ({ searches }, { q, conversation_model_id }) => {
			assert.equal(conversation_model_id, 'convo-host-user');
			if (q === 'first') {
				started.resolve();
				await waiting.promise;
			}
			if (q === 'second') waiting.resolve();
			assert.equal(model.api_key, q === 'second' ? 'byok-key' : 'managed-key');
			return { results: searches.map(() => empty), conversation: { answer: 'Answer', conversation_id: id } };
		},
	});
	const second = await import(`../modules/typesense.js?chat=${randomUUID()}`);
	const chat = (node, tenant, query) => runAiWorkflow(host, tenant, null, () => node.conversationSearch(host, user, query));
	const pending = chat(first, managed, 'first');
	await started.promise;
	await Promise.all([pending, chat(second, byok, 'second')]);
	await chat(first, managed, 'third');
	assert.deepEqual(write.mock.calls.map(({ arguments: [row] }) => row.key_source), ['managed', 'byok', 'managed']);
	assert.equal(locks.size, 0);
});

test('strict keyword searches reject partial groups and accept complete last pages', async (t) => {
	let result = { grouped_hits: [{ hits: [{ document: { id: 'a' } }] }], found: 3 };
	const ts = await fixture(t, { search: async () => result });
	const page = () => ts.searchCollection(host, 'notes', 'report', { strict: true, paginate: true, page: 2, perPage: 2 });
	assert.equal((await page()).hits.length, 1);
	for (result of [{ ...result, search_cutoff: true }, { ...result, partial: true }, { grouped_hits: [{ hits: [] }], found: 3 }]) await assert.rejects(page(), /Incomplete/);
});

test('analysis ranks unique documents and retries only older indexes without grouping', async (t) => {
	const { signal } = new AbortController();
	const calls = [];
	const ts = await fixture(t, { perform: async ({ searches }, params, options) => {
		calls.push(searches);
		assert.equal(options.abortSignal, signal);
		assert.equal(params.per_page, 2);
		if (calls.length === 2) {
			assert.equal(searches.length, 1);
			assert.match(searches[0].collection, /memory/);
			assert.equal(searches[0].group_by, undefined);
			return { results: [{ found: 1, hits: [{ document: { id: 'old' } }] }] };
		}
		assert.ok(searches.every((s) => s.group_by === 'source_id' && s.group_limit === 1 && s.group_missing_values === false));
		const grouped_hits = ['long', 'short'].map((source_id) => ({ hits: [{ document: { id: source_id + '-chunk', source_id } }] }));
		return { results: [{ found: 2, grouped_hits }, { code: 400, error: 'unknown source_id field' }] };
	} });
	const result = await ts.searchAll(host, 'report', { perPage: 2, strict: true, types: ['notes', 'memory'], signal });
	assert.deepEqual(result.notes.hits.map((hit) => hit.document.id), ['long', 'short']);
	assert.equal(result.notes.grouped_hits, undefined);
	assert.equal(result.memory.hits[0].document.id, 'old');
	assert.equal(calls.length, 2);
});

test('analysis and API search keep the Typesense page size within bounds', async (t) => {
	const limits = [];
	const ts = await fixture(t, { perform: async ({ searches }, params) => {
		limits.push(params.per_page);
		return { results: searches.map(() => empty) };
	} });
	for (const perPage of [1000, -1, 2.3]) await ts.searchAll(host, 'report', { perPage, strict: true, types: ['notes'] });
	assert.deepEqual(limits, [250, 1, 2]);
});

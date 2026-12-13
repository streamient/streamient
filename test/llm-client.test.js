import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import config from '../config.js';
import { chatCompletion, parseStreamChunks } from '../modules/llm_client.js';

const parts = [{ text: 'left' }, { thought: true, text: 'private' }, { text: ' right' }];
const candidate = { content: { parts }, finishReason: 'STOP' };

it('reads all visible Gemini parts and handles split SSE frames', async () => {
	const frame = 'data:' + JSON.stringify({ candidates: [candidate] }) + '\r\n\r\n';
	assert.deepEqual(await Array.fromAsync(parseStreamChunks([Buffer.from(frame.slice(0, 9)), Buffer.from(frame.slice(9))])), ['left right']);
	assert.deepEqual(await Array.fromAsync(parseStreamChunks([Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')])), ['ok']);
});

it('fails on provider errors, missing completion and truncated responses', async () => {
	await assert.rejects(Array.fromAsync(parseStreamChunks([Buffer.from('data: [DONE]\n\n')])), /stopped before completion/);
	for (const payload of [{ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'hidden' }] } }] }, { error: { message: 'unavailable' } }, { choices: [{ delta: { content: 'partial' } }] }, { candidates: [{ finishReason: 'MAX_TOKENS' }] }]) {
		await assert.rejects(Array.fromAsync(parseStreamChunks([Buffer.from('data: ' + JSON.stringify(payload) + '\n\n')])), /unavailable|stopped before completion/);
	}
});

describe('LLM client model routing', () => {
	const originalFetch = globalThis.fetch;
	const originalAppUrl = config.appUrl;
	const originalGoogleKey = config.llm.googleApiKey;
	const originalOpenAiKey = config.llm.openaiApiKey;
	const originalIsHosted = config.isHosted;
	let requests;

	beforeEach(() => {
		requests = [];
		config.appUrl = 'http://localhost:3000';
		config.isHosted = false;
		config.llm.openaiApiKey = 'env-openai';
		globalThis.fetch = async (url, options) => {
			requests.push({ url, options, body: JSON.parse(options.body) });
			return {
				ok: true,
				json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] }),
			};
		};
	});

	it('cancels stalled OpenAI and Google requests when the caller disconnects', async () => {
		config.llm.googleApiKey = 'test';
		for (const provider of ['openai', 'google']) {
			const controller = new AbortController();
			globalThis.fetch = async (_, { signal }) => {
				assert.equal(signal.aborted, false);
				controller.abort();
				signal.throwIfAborted();
			};
			await assert.rejects(chatCompletion({ provider, messages: [], signal: controller.signal }), { name: 'AbortError' });
		}
	});

	it('joins visible parts in a nonstreaming Gemini response', async () => {
		config.llm.googleApiKey = 'test';
		globalThis.fetch = async () => ({ ok: true, json: async () => ({ candidates: [candidate] }) });
		assert.equal(await chatCompletion({ provider: 'google', messages: [{ role: 'user', content: 'hi' }] }), 'left right');
	});

	it('rejects nonstreaming responses without a successful finish and visible text', async () => {
		config.llm.googleApiKey = 'test';
		for (const provider of ['openai', 'google']) {
			for (const [reason, text] of [[undefined, 'partial'], ['length', 'partial'], ['max_tokens', 'partial'], ['content_filter', 'blocked'], ['stop', ' '], ['stop', null]]) {
				const response = provider === 'google' ? { candidates: [{ finishReason: reason?.toUpperCase(), content: { parts: [{ text }, { thought: true, text: 'private' }] } }] } : { choices: [{ finish_reason: reason, message: { content: text } }] };
				globalThis.fetch = async () => Response.json(response);
				await assert.rejects(chatCompletion({ provider, messages: [{ role: 'user', content: 'hi' }] }), /stopped before completion/);
			}
		}
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		config.appUrl = originalAppUrl;
		config.llm.googleApiKey = originalGoogleKey;
		config.llm.openaiApiKey = originalOpenAiKey;
		config.isHosted = originalIsHosted;
	});

	it('falls back to the other provider and its default model when the requested provider has no key', async () => {
		config.llm.googleApiKey = '';
		config.llm.openaiApiKey = 'env-openai';

		const content = await chatCompletion({
			provider: 'google',
			model: 'gemini-2.5-flash',
			messages: [{ role: 'user', content: 'hi' }],
		});

		assert.equal(content, 'ok');
		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6-luna');
		assert.equal(requests[0].body.reasoning_effort, 'none');
		assert.equal(requests[0].options.headers.Authorization, 'Bearer env-openai');
	});

	it('uses max_completion_tokens for GPT-5 OpenAI models', async () => {
		await chatCompletion({
			provider: 'openai',
			model: 'gpt-5.4-mini',
			maxTokens: 400,
			messages: [{ role: 'user', content: 'Summarize this note' }],
		});

		assert.equal(requests[0].body.model, 'gpt-5.4-mini');
		assert.equal(requests[0].body.max_tokens, undefined);
		assert.equal(requests[0].body.max_completion_tokens, 400);
	});

	it('uses GPT-6 Chat Completions with no reasoning overhead', async () => {
		await chatCompletion({
			provider: 'openai',
			model: 'gpt-6.1-terra',
			maxTokens: 400,
			messages: [{ role: 'user', content: 'Summarize this note' }],
		});

		assert.equal(requests[0].body.max_tokens, undefined);
		assert.equal(requests[0].body.max_completion_tokens, 400);
		assert.equal(requests[0].body.reasoning_effort, 'none');
	});

	it('uses low reasoning for GPT-6 models that reject none', async () => {
		const efforts = {};
		for (const model of ['gpt-6.1-sol', 'gpt-6.1-sol-2026-10-01', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.4-mini']) {
			await chatCompletion({ provider: 'openai', model, messages: [{ role: 'user', content: 'Hi' }] });
			efforts[model] = requests.at(-1).body.reasoning_effort;
		}
		assert.deepEqual(efforts, { 'gpt-6.1-sol': 'low', 'gpt-6.1-sol-2026-10-01': 'low', 'gpt-6-astra': 'low', 'gpt-6-sol': 'none', 'gpt-6-luna': 'none', 'gpt-5.4-mini': undefined });
	});

	it('sends the configured Gemini thinking level', async () => {
		config.llm.googleApiKey = 'env-gemini';

		await chatCompletion({
			provider: 'google',
			model: 'gemini-3.6-flash',
			thinkingLevel: 'minimal',
			maxTokens: 256,
			messages: [{ role: 'user', content: 'Classify this request' }],
		});

		assert.match(requests[0].url, /models\/gemini-3\.6-flash:/);
		assert.deepEqual(requests[0].body.generationConfig, {
			maxOutputTokens: 256,
			thinkingConfig: { thinkingLevel: 'minimal' },
		});
	});

	it('omits thinkingLevel for older Gemini models', async () => {
		config.llm.googleApiKey = 'env-gemini';

		await chatCompletion({
			provider: 'google',
			model: 'gemini-2.5-flash',
			thinkingLevel: 'minimal',
			messages: [{ role: 'user', content: 'Summarize this note' }],
		});

		assert.equal(requests[0].body.generationConfig.thinkingConfig, undefined);
	});
});

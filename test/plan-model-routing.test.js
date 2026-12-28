import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import config, { getPlanLlmConfig } from '../config.js';
import { runAiWorkflow } from '../services/byo_ai_service.js';
import { AiUsage } from '../model/ai_usage.js';
import { Tenant } from '../modules/tenancy.js';
import { encrypt } from '../modules/encryption.js';
import { chatCompletion, nlSearchCompletion, parseStreamChunks } from '../modules/llm_client.js';

describe('per-plan managed model routing', () => {
	const originalFetch = globalThis.fetch;
	const originalIsHosted = config.isHosted;
	const originalGoogleKey = config.llm.googleApiKey;
	const originalOpenAiKey = config.llm.openaiApiKey;
	const originalChatProvider = config.llm.chatProvider;
	const originalChatModel = config.llm.chatModel;
	const originalFreePlanModels = { ...config.llm.planModels.free };
	const originalProPlanModels = { ...config.llm.planModels.pro };
	const originalEncryptionKey = config.gitEncryptionKey;
	const originalTenantFindOne = Tenant.findOne;
	let requests;
	let writes;
	let tenant;

	beforeEach((t) => {
		writes = [];
		t.mock.method(AiUsage.collection, 'updateOne', async (key, { $inc }) => writes.push({ ...key, ...$inc }));
		requests = [];
		config.isHosted = true;
		config.gitEncryptionKey = '12345678901234567890123456789012';
		config.llm.googleApiKey = 'env-gemini';
		config.llm.openaiApiKey = 'env-openai';
		// Production-style global config points at OpenAI. Managed tenants must
		// land on their plan's model matrix, not the global model.
		config.llm.chatProvider = 'openai';
		config.llm.chatModel = 'gpt-6.1-terra';
		config.llm.planModels.free = {
			provider: 'openai',
			chatProvider: 'openai',
			nlSearchProvider: 'openai',
			conversationProvider: 'openai',
			chat: 'gpt-6-luna',
			nlSearch: 'gpt-6-luna',
			conversation: 'gpt-6-luna',
		};
		config.llm.planModels.pro = {
			provider: 'openai',
			chatProvider: 'openai',
			nlSearchProvider: 'openai',
			conversationProvider: 'openai',
			chat: 'gpt-6.1-terra',
			nlSearch: 'gpt-6-luna',
			conversation: 'gpt-6-luna',
		};
		tenant = {
			host_id: 'host-1',
			plan: 'free',
			settings: { byo_ai: { global: { openai_api_key: '', gemini_api_key: '' } } },
		};
		Tenant.findOne = () => ({ select: () => ({ lean: async () => tenant }) });
		globalThis.fetch = async (url, options) => {
			requests.push({ url: String(url), options, body: JSON.parse(options.body) });
			return {
				ok: true,
				json: async () => ({
					choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
					candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
				}),
			};
		};
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		config.isHosted = originalIsHosted;
		config.gitEncryptionKey = originalEncryptionKey;
		config.llm.googleApiKey = originalGoogleKey;
		config.llm.openaiApiKey = originalOpenAiKey;
		config.llm.chatProvider = originalChatProvider;
		config.llm.chatModel = originalChatModel;
		config.llm.planModels.free = { ...originalFreePlanModels };
		config.llm.planModels.pro = { ...originalProPlanModels };
		Tenant.findOne = originalTenantFindOne;
	});

	it('routes managed Free chat to GPT-6 Luna', async () => {
		const content = await chatCompletion({
			hostId: 'host-1',
			provider: config.llm.chatProvider,
			model: config.llm.chatModel,
			messages: [{ role: 'user', content: 'hi' }],
		});

		assert.equal(content, 'ok');
		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6-luna');
		assert.equal(requests[0].body.reasoning_effort, 'none');
		assert.equal(requests[0].options.headers.Authorization, 'Bearer env-openai');
	});

	it('routes managed Pro chat to GPT-6.1 Terra', async () => {
		tenant.plan = 'pro';

		await chatCompletion({
			hostId: 'host-1',
			provider: config.llm.chatProvider,
			model: config.llm.chatModel,
			messages: [{ role: 'user', content: 'hi' }],
		});

		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6.1-terra');
		assert.equal(requests[0].body.reasoning_effort, 'none');
	});

	it('routes Free intent classification to GPT-6 Luna', async () => {
		await nlSearchCompletion({ hostId: 'host-1', messages: [{ role: 'user', content: 'hi' }] });

		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6-luna');
	});

	it('routes Pro intent classification to GPT-6 Luna', async () => {
		tenant.plan = 'pro';

		await nlSearchCompletion({ hostId: 'host-1', messages: [{ role: 'user', content: 'hi' }] });

		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6-luna');
	});

	it('routes Pro Typesense conversations to GPT-6 Luna', () => {
		assert.deepEqual(getPlanLlmConfig('pro', 'conversation'), {
			provider: 'openai',
			model: 'gpt-6-luna',
			thinkingLevel: '',
		});
	});

	it('falls back to the legacy plan provider when a slot provider is unset', async () => {
		config.llm.planModels.free.provider = 'google';
		delete config.llm.planModels.free.chatProvider;
		config.llm.planModels.free.chat = 'gemini-3.5-flash-lite';

		await chatCompletion({ hostId: 'host-1', messages: [{ role: 'user', content: 'hi' }] });

		assert.match(requests[0].url, /models\/gemini-3\.5-flash-lite:/);
	});

	it('keeps BYOK tenants on their own key and the global model config', async () => {
		tenant.settings.byo_ai.global.openai_api_key = encrypt('tenant-openai');

		await chatCompletion({
			hostId: 'host-1',
			provider: config.llm.chatProvider,
			model: config.llm.chatModel,
			messages: [{ role: 'user', content: 'hi' }],
		});

		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6.1-terra');
		assert.equal(requests[0].options.headers.Authorization, 'Bearer tenant-openai');
		assert.equal(writes[0].key_source, 'byok');
		assert.equal(writes[0].unpriced_calls, undefined);
	});

	it('keeps self-hosted installs on the deployment-global model and env keys', async () => {
		config.isHosted = false;

		await chatCompletion({
			hostId: 'host-1',
			provider: config.llm.chatProvider,
			model: config.llm.chatModel,
			messages: [{ role: 'user', content: 'hi' }],
		});

		assert.match(requests[0].url, /api\.openai\.com/);
		assert.equal(requests[0].body.model, 'gpt-6.1-terra');
		assert.equal(requests[0].options.headers.Authorization, 'Bearer env-openai');
	});

	it('falls back to the other provider default when the slot provider has no env key', async () => {
		config.llm.openaiApiKey = '';

		await chatCompletion({ hostId: 'host-1', messages: [{ role: 'user', content: 'hi' }] });

		// Provider switched away from the plan's provider, so the plan model no
		// longer applies — the resolved provider's default model does.
		assert.match(requests[0].url, /models\/gemini-3\.6-flash:/);
		assert.match(requests[0].url, /key=env-gemini/);
		assert.equal(writes[0].provider, 'google');
		assert.equal(writes[0].model, 'gemini-3.6-flash');
		assert.equal(writes[0].unpriced_calls, 1);
	});

	it('does not switch an exempt workflow to platform keys when BYOK is removed mid-chat', async () => {
		const snapshot = { plan: 'free', settings: { byo_ai: { global: { openai_api_key: encrypt('own-key') } } } };
		await runAiWorkflow('host-1', snapshot, null, async () => {
			await nlSearchCompletion({ hostId: 'host-1', messages: [] });
			await chatCompletion({ hostId: 'host-1', messages: [] });
		});
		assert.deepEqual(requests.map((r) => r.options.headers.Authorization), ['Bearer own-key', 'Bearer own-key']);
		assert.deepEqual(writes.map((row) => row.key_source), ['byok', 'byok']);
	});

	it('tracks Team intent and answer calls separately and never stores prompts or keys', async () => {
		tenant.plan = 'team';
		const messages = [{ role: 'user', content: 'private-text' }];
		await nlSearchCompletion({ hostId: 'host-1', messages });
		await chatCompletion({ hostId: 'host-1', messages });
		assert.deepEqual(writes.map((row) => row.model), ['gpt-6-luna', 'gpt-6.1-terra']);
		assert.doesNotMatch(JSON.stringify(writes), /private-text|env-openai/);
	});

	it('records OpenAI streamed usage after the final visible token, including cache reads and writes', async () => {
		const usage = { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 200 }, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } };
		let options;
		globalThis.fetch = async (_, request) => {
			options = JSON.parse(request.body).stream_options;
			return new Response('data: {"choices":[{"finish_reason":"stop","delta":{"content":"answer"}}]}\n\ndata: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n');
		};
		const body = await chatCompletion({ hostId: 'host-1', messages: [], stream: true });
		assert.deepEqual(await Array.fromAsync(parseStreamChunks(body)), ['answer']);
		assert.equal(options.include_usage, true);
		assert.equal(writes.length, 1);
		assert.equal(writes[0].estimated_usd, (400 * 0.1 + 400 * 0.01 + 200 * 0.125 + 50 * 0.5) / 1e6);
		assert.equal(writes[0].thinking_tokens, 30);
		assert.equal(writes[0].output_tokens, 50);
	});

	it('records trailing OpenAI usage once even when the answer hits the token limit', async () => {
		const frames = [
			{ choices: [{ delta: { content: 'partial' } }] },
			{ choices: [{ finish_reason: 'length', delta: {} }] },
			{ choices: [], usage: { prompt_tokens: 50, completion_tokens: 4096 } },
		];
		const chunks = frames.map(frame => Buffer.from('data: ' + JSON.stringify(frame) + '\n\n'));
		chunks.push(Buffer.from('data: [DONE]\n\n'));
		globalThis.fetch = async () => new Response(ReadableStream.from(chunks));
		const body = await chatCompletion({ hostId: 'host-1', messages: [], stream: true });
		const stream = parseStreamChunks(body);
		assert.equal((await stream.next()).value, 'partial');
		await assert.rejects(stream.next(), /stopped before completion/);
		assert.equal(writes.length, 1);
		assert.equal(writes[0].input_tokens, 50);
		assert.equal(writes[0].output_tokens, 4096);
		assert.equal(writes[0].estimated_usd, (50 * 0.1 + 4096 * 0.5) / 1e6);
	});

	it('uses the last cumulative Gemini usage including thoughts only once', async () => {
		config.llm.openaiApiKey = '';
		const usageMetadata = { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 };
		const frames = [{ usageMetadata: { promptTokenCount: 90 } }, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }], usageMetadata }];
		globalThis.fetch = async () => new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''));
		const body = await chatCompletion({ hostId: 'host-1', messages: [], stream: true });
		assert.deepEqual(await Array.fromAsync(parseStreamChunks(body)), ['ok']);
		assert.equal(writes.length, 1);
		assert.equal(writes[0].input_tokens, 100);
		assert.equal(writes[0].cached_tokens, 40);
		assert.equal(writes[0].output_tokens, 15);
		assert.equal(writes[0].thinking_tokens, 5);
		assert.equal(writes[0].estimated_calls, 1);
	});

	it('records incomplete billable responses, missing usage and interrupted streams', async () => {
		globalThis.fetch = async () => Response.json({ choices: [{ finish_reason: 'length' }], usage: { cost_usd: 0.003, prompt_tokens: 50, completion_tokens: 5 } });
		await assert.rejects(chatCompletion({ hostId: 'host-1', messages: [] }), /stopped before completion/);
		assert.equal(writes[0].reported_usd, 0.003);
		assert.equal(writes[0].estimated_calls, undefined);
		globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
		const body = await chatCompletion({ hostId: 'host-1', messages: [], stream: true });
		await assert.rejects(Array.fromAsync(parseStreamChunks(body)), /stopped before completion/);
		assert.equal(writes[1].unpriced_calls, 1);
	});
});

import config, { getPlanLlmConfig } from '../config.js';
import { resolveLlmKeyContext } from '../services/byo_ai_service.js';
import { recordAiCall } from '../services/ai_usage_service.js';
import * as OtelRuntime from './otel_runtime.js';

const streamCalls = new WeakMap();

const PROVIDERS = {
	openai: {
		baseUrl: 'https://api.openai.com/v1',
		defaultModel: config.llm.openaiModel,
	},
	google: {
		baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
		defaultModel: config.llm.googleModel,
	},
	groq: {
		baseUrl: 'https://api.groq.com/openai/v1',
		defaultModel: 'llama-3.3-70b-versatile',
	},
	cerebras: {
		baseUrl: 'https://api.cerebras.ai/v1',
		defaultModel: 'llama-3.3-70b',
	},
};

function usesMaxCompletionTokens(providerName, model = '') {
	if (providerName !== 'openai') return false;
	return /^(gpt-[56]|gpt-4\.1|o[134]|o\d)/i.test(String(model || ''));
}

// GPT-6 runs with the lowest reasoning effort; GPT-6 Astra and GPT-6.1 Sol reject 'none'.
function getOpenAiReasoningEffort(providerName, model = '') {
	const id = String(model || '');
	if (providerName !== 'openai' || !/^gpt-6(?:[-.]|$)/i.test(id)) return '';
	return /^gpt-6(?:\.\d+)?-astra|^gpt-6\.\d+-sol/i.test(id) ? 'low' : 'none';
}

function applyTokenLimit(body, providerName, model, maxTokens) {
	if (usesMaxCompletionTokens(providerName, model)) {
		body.max_completion_tokens = maxTokens;
		return body;
	}
	body.max_tokens = maxTokens;
	return body;
}

function supportsGoogleThinkingLevel(model = '') {
	return /^gemini-3(?:[.-]|$)/i.test(String(model));
}

// BYOK provider fallback order: try the requested provider first, then the
// other user-facing provider. This makes "bring your own OpenAI OR Gemini key"
// work — a tenant only needs one key, whichever provider it's for.
const BYO_FALLBACK_ORDER = {
	openai: ['openai', 'google'],
	google: ['google', 'openai'],
	gemini: ['google', 'openai'],
};

/**
 * Resolve provider name, API key, and key context.
 * Accepts an explicit provider string or falls back to config.llm.chatProvider —
 * except for managed (platform-key) tenants, whose provider comes from the
 * plan's model matrix (config.llm.planModels) regardless of the deployment's
 * global provider setting. If the resolved provider has no key but the other
 * one does, it switches (the caller then uses that provider's default model).
 */
async function resolveProvider(providerName, options = {}) {
	const ctx = await resolveLlmKeyContext({ hostId: options.hostId, scope: options.scope });
	let requested = providerName || config.llm.chatProvider || 'google';
	if (ctx.mode === 'managed') {
		requested = getPlanLlmConfig(ctx.plan, options.purpose).provider;
	}
	if (!PROVIDERS[requested]) throw new Error(`Unknown LLM provider: ${requested}`);
	const candidates = BYO_FALLBACK_ORDER[requested] || [requested];

	for (const name of candidates) {
		const provider = PROVIDERS[name];
		if (!provider) continue;
		const apiKey = ctx.keys[name] || '';
		if (apiKey) return { name, provider, apiKey, ctx, switched: name !== requested };
	}

	const err = new Error('No AI API key is configured. Add your OpenAI or Gemini API key in Settings → AI to enable AI features.');
	err.code = 'NO_AI_API_KEY';
	err.status = 400;
	throw err;
}

/**
 * True when an LLM API key is resolvable for this host — a personal BYO key, or
 * a managed/env key for Pro / active trial / self-hosted. Lets callers surface a
 * friendly "add your key" message before attempting any LLM or Typesense call.
 */
export async function hasLlmApiKey({ hostId = null, provider, scope = 'global', purpose = 'chat' } = {}) {
	try {
		await resolveProvider(provider, { hostId, scope, purpose });
		return true;
	} catch (err) {
		if (err?.code === 'NO_AI_API_KEY') return false;
		throw err;
	}
}

/**
 * Chat completion — returns streaming response or full text.
 *
 * Options:
 *   messages  - Array of {role, content} messages
 *   stream    - Boolean, return a ReadableStream (default false)
 *   provider  - Explicit provider name (overrides config)
 *   model     - Explicit model name (overrides config)
 *   maxTokens - Max tokens (default 4096)
 *   hostId    - Tenant host ID for account-scoped API key resolution
 *   scope     - LLM key scope: global or email
 *   purpose   - Managed model matrix slot: 'chat' | 'nlSearch' (default 'chat')
 *   thinkingLevel - Gemini thinking level override (minimal, low, medium, high)
 */
export async function chatCompletion({ messages, stream = false, provider: providerOverride, model: modelOverride, maxTokens = 4096, hostId = null, scope = 'global', purpose = 'chat', thinkingLevel: thinkingLevelOverride, signal }) {
	signal?.throwIfAborted();
	const { name, provider, apiKey, ctx, switched } = await resolveProvider(providerOverride, { hostId, scope, purpose });
	// When we fell back to a different provider than requested, the configured
	// model override was for the original provider — use the resolved provider's
	// default model instead. Managed (platform-key) tenants are forced onto their
	// plan's model — the caller's override only applies to BYOK/self-hosted.
	let model;
	let thinkingLevel = thinkingLevelOverride;
	if (ctx.mode === 'managed') {
		const planConfig = getPlanLlmConfig(ctx.plan, purpose);
		model = (switched ? '' : planConfig.model) || provider.defaultModel;
		if (thinkingLevel === undefined) thinkingLevel = planConfig.thinkingLevel;
	} else {
		model = (switched ? '' : modelOverride) || provider.defaultModel;
		if (thinkingLevel === undefined) thinkingLevel = config.llm[`${purpose}ThinkingLevel`] || '';
	}
	const googleThinkingLevel = name === 'google' && supportsGoogleThinkingLevel(model) ? thinkingLevel : '';

	return OtelRuntime.createCustomSpan('gen_ai.chat.completion', async (span) => {
		span.setAttribute('gen_ai.system', name);
		span.setAttribute('gen_ai.request.model', model);
		span.setAttribute('gen_ai.request.max_tokens', maxTokens);
		span.setAttribute('gen_ai.request.stream', stream);
		span.setAttribute('gen_ai.input.messages', messages.length);
		span.setAttribute('gen_ai.input.estimated_tokens', estimateMessageTokens(messages));
		if (googleThinkingLevel) span.setAttribute('gen_ai.request.thinking_level', googleThinkingLevel);

		const deadline = AbortSignal.timeout(120_000);
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const call = { host_id: hostId, provider: name, model, key_source: ctx.mode };
		const args = { signal: requestSignal, messages, model, stream, apiKey, maxTokens };
		let data;
		let streaming = false;
		try {
			const response = name === 'google'
				? await googleChat({ ...args, thinkingLevel: googleThinkingLevel })
				: await openAiChat({ ...args, provider, name });
			span.setAttribute('http.response.status_code', response.status);
			if (!response.ok) {
				const detail = await response.text();
				throw new Error(`${name === 'google' ? 'Gemini' : 'LLM'} API error (${response.status}): ${detail}`);
			}
			if (stream) {
				streamCalls.set(response.body, call);
				streaming = true;
				return response.body;
			}
			data = await response.json();
			const candidate = data?.candidates?.[0];
			const choice = data?.choices?.[0];
			const content = name === 'google' ? geminiText(candidate) : choice?.message?.content;
			const finished = name === 'google' ? candidate?.finishReason === 'STOP' : choice?.finish_reason === 'stop';
			if (data?.error || !finished || typeof content !== 'string' || !content.trim()) throw new Error('AI response stopped before completion');
			span.setAttribute('gen_ai.output.estimated_tokens', estimateTextTokens(content));
			if (data.usage) {
				span.setAttribute('gen_ai.usage.input_tokens', data.usage.prompt_tokens || 0);
				span.setAttribute('gen_ai.usage.output_tokens', data.usage.completion_tokens || 0);
			}
			return content;
		} finally {
			if (!streaming) await recordAiCall(call, data ?? {});
		}
	});
}

function estimateTextTokens(value) {
	return Math.ceil(String(value || '').length / 4);
}

function estimateMessageTokens(messages = []) {
	return messages.reduce((sum, message) => sum + estimateTextTokens(message.content), 0);
}

function openAiChat({ signal, messages, model, stream, apiKey, maxTokens, provider, name }) {
	const body = applyTokenLimit({
		model,
		messages,
		stream,
	}, name, model, maxTokens);
	if (stream && name === 'openai') body.stream_options = { include_usage: true };
	const reasoningEffort = getOpenAiReasoningEffort(name, model);
	if (reasoningEffort) body.reasoning_effort = reasoningEffort;
	return fetch(`${provider.baseUrl}/chat/completions`, {
		method: 'POST',
		signal,
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(body),
	});
}

function googleChat({ signal, messages, model, stream, apiKey, maxTokens = 4096, thinkingLevel = '' }) {
	// Convert OpenAI format to Gemini format
	const contents = messages
		.filter((m) => m.role !== 'system')
		.map((m) => ({
			role: m.role === 'assistant' ? 'model' : 'user',
			parts: [{ text: m.content }],
		}));

	const systemInstruction = messages.find((m) => m.role === 'system');

	const endpoint = stream ? 'streamGenerateContent' : 'generateContent';
	const url = `${PROVIDERS.google.baseUrl}/models/${model}:${endpoint}?key=${apiKey}${stream ? '&alt=sse' : ''}`;

	const body = { contents, generationConfig: { maxOutputTokens: maxTokens } };
	if (thinkingLevel) body.generationConfig.thinkingConfig = { thinkingLevel };
	if (systemInstruction) {
		body.systemInstruction = { parts: [{ text: systemInstruction.content }] };
	}

	return fetch(url, {
		signal,
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

function geminiText(candidate) {
	const parts = candidate?.content?.parts;
	if (!Array.isArray(parts)) return '';
	return parts.filter((part) => part && !part.thought && typeof part.text === 'string').map((part) => part.text).join('');
}

/**
 * Convenience: chat completion using the NL search model (lightweight, fast).
 */
export async function nlSearchCompletion({ signal, messages, maxTokens = 1024, hostId = null, scope = 'global' }) {
	return chatCompletion({
		signal,
		messages,
		provider: config.llm.nlSearchProvider,
		model: config.llm.nlSearchModel,
		maxTokens,
		hostId,
		scope,
		purpose: 'nlSearch',
	});
}

/**
 * Convenience: chat completion using the main chat model (richer).
 */
export async function chatModelCompletion({ signal, messages, stream = false, maxTokens = 4096, hostId = null, scope = 'global' }) {
	return chatCompletion({
		signal,
		messages,
		stream,
		provider: config.llm.chatProvider,
		model: config.llm.chatModel,
		maxTokens,
		hostId,
		scope,
		purpose: 'chat',
	});
}

/**
 * Parse an LLM streaming response body into an async iterator of text chunks.
 * Handles both OpenAI-compatible SSE and Google Gemini SSE formats.
 */
export async function* parseStreamChunks(body) {
	const call = streamCalls.get(body);
	streamCalls.delete(body);
	const usage = {};
	try {
		yield* readStream(body, usage);
	} finally {
		if (call) await recordAiCall(call, usage);
	}
}

async function* readStream(body, usage) {
	const decoder = new TextDecoder();
	let buffer = '';
	let finished = false;
	let incomplete = false;
	let visible = false;

	for await (const chunk of body) {
		buffer += decoder.decode(chunk, { stream: true });
		const lines = buffer.split('\n');
		buffer = lines.pop() || '';
		for (const line of lines) {
			if (!line.startsWith('data:')) continue;
			const payload = line.slice(5).trim();
			if (payload === '[DONE]') {
				if (incomplete || !visible) throw new Error('AI response stopped before completion');
				return;
			}
			if (!payload) continue;
			const json = JSON.parse(payload);
			// Provider frames are cumulative. Keep only the latest totals, including usage-only frames.
			if (json.usage || json.usageMetadata) usage.usage = json.usage ?? json.usageMetadata;
			if (json.cost_usd != null || json.billed_cost_usd != null) usage.cost_usd = json.billed_cost_usd ?? json.cost_usd;
			if (json.error) throw new Error(json.error.message || 'AI provider stream failed');
			const candidate = json.candidates?.[0];
			const choice = json.choices?.[0];
			const reason = candidate?.finishReason || choice?.finish_reason;
			// OpenAI sends its final usage after the finish reason, even for truncated answers.
			if (reason && reason.toLowerCase() !== 'stop') incomplete = true;
			if (incomplete) continue;
			if (reason) finished = true;
			const text = choice?.delta?.content || geminiText(candidate);
			if (text.trim()) visible = true;
			if (text) yield text;
		}
	}
	// Gemini closes after a finishReason. Compatible providers may send [DONE].
	if (incomplete || !finished || !visible || buffer.trim()) throw new Error('AI response stopped before completion');
}

/**
 * Resolve the current chat provider name.
 */
export function getChatProviderName() {
	return config.llm.chatProvider || 'google';
}

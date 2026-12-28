import { AiUsage } from '../model/ai_usage.js';
import { aiPricing } from '../config/ai_pricing.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('ai-usage');

// One workspace row per UTC day. The atomic pre-image distinguishes the last allowed request from a rejected one.
export async function reserveAiWorkflow(host_id, day, limit, byok, lifetime = false) {
	const exempt = byok && !lifetime;
	const counted = { $ifNull: ['$counted_workflows', 0] };
	const allowed = !exempt && limit ? { $lt: [counted, limit] } : true;
	const increment = { $cond: [allowed, 1, 0] };
	const previous = await AiUsage.findOneAndUpdate(
		{ host_id, day, key_source: 'workspace', provider: '', model: '' },
		[{ $set: {
			workflows: { $add: [{ $ifNull: ['$workflows', 0] }, increment] },
			byok_workflows: { $add: [{ $ifNull: ['$byok_workflows', 0] }, byok ? increment : 0] },
			counted_workflows: { $add: [counted, exempt ? 0 : increment] },
		} }],
		{ upsert: true, returnDocument: 'before', updatePipeline: true },
	).lean();
	return previous?.counted_workflows || 0;
}

function tokenCount(value) {
	return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function estimateCost(price, day, tokens, longWrites) {
	if (price?.change && day >= price.change.day) price = price.change;
	const { input_tokens: input, cached_tokens: cached, cache_write_tokens: writes, output_tokens: output } = tokens;
	if (!price || input === null || output === null || input < cached + writes || writes < longWrites || output < tokens.thinking_tokens) return null;
	const long = price.longContext && input > price.longContext;
	// Cache reads and writes are subsets of input. OpenAI 12-hour writes cost twice the default 30-minute write.
	const writeCost = writes ? (writes + longWrites) * price.input * price.cacheWrite : 0;
	const promptCost = (input - cached - writes) * price.input + cached * price.cached + writeCost;
	const cost = (promptCost * (long ? 2 : 1) + output * price.output * (long ? 1.5 : 1)) / 1e6;
	return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

export async function recordAiCall({ host_id, provider, model, key_source }, data = {}) {
	if (!host_id || !['managed', 'byok'].includes(key_source)) return;
	const day = new Date().toISOString().slice(0, 10);
	const usage = data.usageMetadata ?? data.usage ?? {};
	const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
	const thinking = tokenCount(usage.thoughtsTokenCount ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens) ?? 0;
	const candidates = tokenCount(usage.candidatesTokenCount);
	const tokens = {
		input_tokens: tokenCount(usage.promptTokenCount ?? usage.prompt_tokens ?? usage.input_tokens),
		cached_tokens: tokenCount(usage.cachedContentTokenCount ?? details?.cached_tokens) ?? 0,
		cache_write_tokens: tokenCount(details?.cache_write_tokens) ?? 0,
		output_tokens: candidates === null ? tokenCount(usage.completion_tokens ?? usage.output_tokens) : candidates + thinking,
		thinking_tokens: thinking,
	};
	const increments = { calls: 1, ...tokens };
	if (key_source === 'managed') {
		const reported = usage.billed_cost_usd ?? usage.cost_usd ?? data.billed_cost_usd ?? data.cost_usd ?? (usage.currency === 'USD' ? usage.cost : null);
		const estimate = estimateCost(aiPricing[provider + '/' + model], day, tokens, tokenCount(details?.cache_write_tokens_details?.ttl_12h_tokens) ?? 0);
		if (Number.isFinite(reported) && reported >= 0) Object.assign(increments, { reported_calls: 1, reported_usd: reported });
		else if (estimate !== null) Object.assign(increments, { estimated_calls: 1, estimated_usd: estimate });
		else increments.unpriced_calls = 1;
	}
	increments.input_tokens ??= 0;
	increments.output_tokens ??= 0;
	try {
		await AiUsage.updateOne({ host_id, day, key_source, provider, model }, { $inc: increments }, { upsert: true });
	} catch (error) {
		log.warn({ host_id, provider, model, code: error.code }, 'Could not record AI usage');
	}
}

export async function workspaceAiUsage(host_id, since = new Date().toISOString().slice(0, 7) + '-01') {
	if (typeof host_id !== 'string' || !host_id) throw new Error('Workspace ID required');
	const day = since instanceof Date ? since.toISOString().slice(0, 10) : since;
	const rows = await AiUsage.find({ host_id, day: { $gte: day } }).lean();
	const totals = { calls: 0, workflows: 0, byok_workflows: 0, input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 0, thinking_tokens: 0, reported_calls: 0, reported_usd: 0, estimated_calls: 0, estimated_usd: 0, unpriced_calls: 0 };
	let byok_calls = 0;
	for (const row of rows) {
		for (const key of Object.keys(totals)) totals[key] += row[key] || 0;
		if (row.key_source === 'byok') byok_calls += row.calls;
	}
	return { ...totals, byok_calls };
}

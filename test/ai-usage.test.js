import assert from 'node:assert/strict';
import test from 'node:test';
import { AiUsage } from '../model/ai_usage.js';
import { recordAiCall, workspaceAiUsage } from '../services/ai_usage_service.js';

const call = { host_id: 'one', provider: 'openai', model: 'gpt-6.1-terra', key_source: 'managed' };

test('workspace summary separates BYOK, reported spend, calculated estimates and unpriced calls', async (t) => {
	const rows = [{ workflows: 3, byok_workflows: 1 }];
	t.mock.method(AiUsage.collection, 'updateOne', async (key, { $inc }) => rows.push({ ...key, ...$inc }));
	t.mock.method(AiUsage, 'find', (filter) => {
		assert.deepEqual(filter, { host_id: 'one', day: { $gte: '2026-01-01' } });
		return { lean: async () => rows };
	});
	const usage = { prompt_tokens: 300000, prompt_tokens_details: { cached_tokens: 100000 }, completion_tokens: 20000 };
	await recordAiCall(call, { usage });
	await recordAiCall(call, { usage: { ...usage, cost_usd: 0.09 } });
	await recordAiCall(call, { usage: { billed_cost_usd: 0 } });
	await recordAiCall({ ...call, model: 'uncatalogued' }, { usage });
	await recordAiCall(call, { usage: { prompt_tokens: 50 } });
	await recordAiCall({ ...call, key_source: 'byok' }, { usage: { ...usage, cost_usd: 2 } });
	await recordAiCall({ ...call, key_source: 'env' }, { usage });
	const totals = await workspaceAiUsage('one', new Date('2026-01-01'));
	assert.equal(totals.calls, 6);
	assert.equal(totals.byok_calls, 1);
	assert.equal(totals.workflows, 3);
	assert.equal(totals.byok_workflows, 1);
	assert.equal(totals.input_tokens, 1200050);
	assert.equal(totals.cached_tokens, 400000);
	assert.equal(totals.estimated_calls, 1);
	assert.equal(totals.estimated_usd, (200000 * 2 + 100000 * 0.1 + 20000 * 7.5) / 1e6);
	assert.equal(totals.reported_calls, 2);
	assert.equal(totals.reported_usd, 0.09);
	assert.equal(totals.unpriced_calls, 2);
	await assert.rejects(workspaceAiUsage(null), /Workspace ID required/);
});

test('the Gemini rate change applies only to calls from the effective date', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T23:59:59Z') });
	const costs = [];
	t.mock.method(AiUsage.collection, 'updateOne', async (_, { $inc }) => costs.push($inc.estimated_usd));
	const google = { ...call, provider: 'google', model: 'gemini-3.6-flash' };
	const data = { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 } };
	await recordAiCall(google, data);
	t.mock.timers.tick(1000);
	await recordAiCall(google, data);
	assert.deepEqual(costs, [(60 * 0.75 + 40 * 0.075 + 15 * 3.75) / 1e6, (60 * 1.5 + 40 * 0.15 + 15 * 7.5) / 1e6]);
});

test('an unavailable accounting store does not discard an answer', async (t) => {
	t.mock.method(AiUsage, 'updateOne', async () => { throw new Error('offline'); });
	await assert.doesNotReject(recordAiCall(call));
});

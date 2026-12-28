import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { AiUsage } from '../model/ai_usage.js';
import { recordAiCall, reserveAiWorkflow, workspaceAiUsage } from '../services/ai_usage_service.js';

test('concurrent workspace reservations and provider charges share one row per UTC day and source', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1' }, async (t) => {
	const dbName = 'streamient_ai_usage_test_' + new mongoose.Types.ObjectId();
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.name, dbName);
	t.after(async () => {
		await mongoose.connection.dropDatabase();
		await mongoose.disconnect();
	});
	await AiUsage.init();
	const day = new Date().toISOString().slice(0, 10);
	const counts = await Promise.all(Array.from({ length: 20 }, () => reserveAiWorkflow('one', day, 3, false)));
	assert.equal(counts.filter((n) => n < 3).length, 3);
	await Promise.all(Array.from({ length: 5 }, () => reserveAiWorkflow('one', day, 3, true)));
	assert.equal(await reserveAiWorkflow('one', day, 3, false), 3);
	assert.equal(await reserveAiWorkflow('two', day, 3, false), 0);
	assert.equal(await reserveAiWorkflow('one', '2020-01-01', 3, false), 0);
	const call = { host_id: 'one', provider: 'openai', model: 'gpt-6-luna', key_source: 'managed' };
	await Promise.all(Array.from({ length: 10 }, () => recordAiCall(call, { usage: { prompt_tokens: 100, completion_tokens: 10 } })));
	await recordAiCall({ ...call, key_source: 'byok' }, { usage: { cost_usd: 5 } });
	const totals = await workspaceAiUsage('one', day);
	assert.equal(totals.workflows, 8);
	assert.equal(totals.byok_workflows, 5);
	assert.equal(totals.calls, 11);
	assert.equal(totals.byok_calls, 1);
	assert.equal(totals.estimated_calls, 10);
	assert.equal(totals.reported_usd, 0);
	assert.equal(totals.input_tokens, 1000);
	assert.equal(await AiUsage.countDocuments({ host_id: 'one', day }), 3);
});

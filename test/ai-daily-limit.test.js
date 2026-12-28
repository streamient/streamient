import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { AiUsage } from '../model/ai_usage.js';
import { SystemSetting } from '../model/system_setting.js';
import { Tenant } from '../modules/tenancy.js';
import { createAiDailyLimiter } from '../middleware/rate_limit.js';

function createServer(decorate) {
	const app = express();
	app.use(express.json());
	app.use((req, _res, next) => {
		decorate(req);
		next();
	});
	app.post('/chat', createAiDailyLimiter(), (_req, res) => res.json({ ok: true }));
	return app.listen(0);
}

async function post(server) {
	const { port } = server.address();
	return fetch(`http://127.0.0.1:${port}/chat`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: '{}',
	});
}

function closeServer(server) {
	return new Promise((resolve) => server.close(resolve));
}

describe('stored daily AI limit', () => {
	const originalTenantFindOne = Tenant.findOne;
	const hostPrefix = `${Date.now()}-${process.pid}`;
	let hostSequence = 0;
	let tenant;

	const hostedAccount = (req, hostId = 'host-1') => {
		req.isHosted = true;
		req.host_id = hostId;
	};

	beforeEach((t) => {
		const counts = new Map();
		t.mock.method(AiUsage.collection, 'findOneAndUpdate', async (filter, update, options) => {
			assert.equal(options.upsert, true);
			assert.equal(options.returnDocument, 'before');
			assert.equal(filter.key_source, 'workspace');
			const id = JSON.stringify(filter);
			const used = counts.get(id) || 0;
			const increment = update[0].$set.counted_workflows.$add[1];
			if (increment && (increment.$cond[0] === true || used < increment.$cond[0].$lt[1])) counts.set(id, used + 1);
			return used ? { counted_workflows: used } : null;
		});
		tenant = {
			host_id: 'host-1',
			plan: 'free',
			limit_ai_workflows_per_day: 3,
			settings: { byo_ai: { global: { openai_api_key: '', gemini_api_key: '' } } },
		};
		Tenant.findOne = () => ({ select: () => ({ lean: async () => tenant }) });
	});

	afterEach(() => {
		Tenant.findOne = originalTenantFindOne;
	});

	async function assertCapped(decorate = hostedAccount) {
		const hostId = `host-${hostPrefix}-${++hostSequence}`;
		const server = createServer((req) => decorate(req, hostId));
		try {
			for (let i = 0; i < 3; i++) {
				assert.equal((await post(server)).status, 200);
			}
			const response = await post(server);
			const json = await response.json();
			assert.equal(response.status, 429);
			assert.ok(Number(response.headers.get('retry-after')) > 0);
			assert.equal(json.code, 'AI_DAILY_LIMIT');
			assert.equal(json.limit, 3);
			assert.match(json.error, /account allows 3 AI workflows/);
		} finally {
			await closeServer(server);
		}
	}

	it('enforces the stored limit for hosted Free accounts', async () => {
		await assertCapped();
	});

	it('counts Free BYOK and Free trial BYOK against the workspace cap', async () => {
		tenant.settings.byo_ai.global.gemini_api_key = 'encrypted-value';
		await assertCapped();
		await assertCapped((req, hostId) => {
			hostedAccount(req, hostId);
			req.billingUser = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 86_400_000) };
		});
	});

	it('uses configured managed plan defaults and gives a Free trial the Team quota', async (t) => {
		t.mock.method(SystemSetting, 'findOne', async ({ key }) => {
			assert.equal(key, 'billing.ai_daily_limits');
			return { value: { pro: 3, team: 3 } };
		});
		delete tenant.limit_ai_workflows_per_day;
		for (const plan of ['pro', 'team']) {
			tenant.plan = plan;
			await assertCapped();
		}
		tenant.plan = 'free';
		tenant.settings.byo_ai.global.openai_api_key = 'encrypted-value';
		await assertCapped((req, hostId) => {
			hostedAccount(req, hostId);
			req.billingUser = { subscription_status: 'trialing' };
		});
	});

	it('pools concurrent requests across routers and exempts only paid BYOK workflows', async () => {
		const web = createServer((req) => hostedAccount(req));
		const mobile = createServer((req) => hostedAccount(req));
		try {
			const responses = await Promise.all([post(web), post(mobile), post(web), post(mobile)]);
			assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 200, 429]);
			tenant.settings.byo_ai.global.openai_api_key = 'encrypted-value';
			assert.equal((await post(web)).status, 429);
			for (const plan of ['pro', 'team']) {
				tenant.plan = plan;
				assert.equal((await post(mobile)).status, 200);
			}
			tenant.settings.byo_ai.global.openai_api_key = '';
			assert.equal((await post(web)).status, 429);
		} finally {
			await Promise.all([closeServer(web), closeServer(mobile)]);
		}
	});

	it('rejects a capped request if the reservation fails and still permits paid BYOK', async (t) => {
		t.mock.method(AiUsage, 'findOneAndUpdate', () => { throw new Error('offline'); });
		const server = createServer((req) => hostedAccount(req));
		try {
			assert.equal((await post(server)).status, 503);
			tenant.plan = 'pro';
			tenant.settings.byo_ai.global.openai_api_key = 'encrypted-value';
			assert.equal((await post(server)).status, 200);
		} finally {
			await closeServer(server);
		}
	});

	it('is unlimited for self-hosted requests', async () => {
		const server = createServer((req) => {
			req.isHosted = false;
			req.host_id = 'host-1';
		});
		try {
			for (let i = 0; i < 5; i++) assert.equal((await post(server)).status, 200);
		} finally {
			await closeServer(server);
		}
	});

	it('treats a stored zero as unlimited', async () => {
		tenant.limit_ai_workflows_per_day = 0;
		const server = createServer((req) => hostedAccount(req));
		try {
			for (let i = 0; i < 5; i++) assert.equal((await post(server)).status, 200);
		} finally {
			await closeServer(server);
		}
	});
});

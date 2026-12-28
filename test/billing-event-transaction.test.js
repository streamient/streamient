import { items as subscriptionItems, monthlyPrices, catalogPrice } from './helpers/billing-prices.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';

import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import { applySubscriptionPlanEvent, applySubscriptionToUser, ensureFreeSubscriptionForAccountHolder } from '../services/billing_service.js';

async function runTransaction(callback) {
	const session = await mongoose.connection.startSession();
	try {
		return await session.withTransaction(() => callback(session));
	} finally {
		await session.endSession();
	}
}

test('subscription User/Tenant publication is atomic and cancellation wins ties', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_billing_test_${crypto.randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([User.init(), Tenant.init()]);

	const tenant = await Tenant.create({ owner: new mongoose.Types.ObjectId(), host_id: 'billing-host', name: 'Billing', plan: 'pro' });
	const user = await User.create({
		_id: tenant.owner,
		email: 'billing@example.invalid',
		name: 'Billing',
		password: 'integration-only',
		is_active: true,
		host_id: 'billing-host',
		tenant: tenant._id,
		stripe_subscription_id: 'sub_1',
		subscription_status: 'active',
	});
	const sub = (status) => ({ id: 'sub_1', status, trial_end: null, items: subscriptionItems() });
	const publish = (terminal, created) => runTransaction((session) => applySubscriptionPlanEvent(sub(terminal ? 'canceled' : 'active'), created, { terminal, session }));

	// Active update then a same-second cancellation: cancellation must win the tie.
	await publish(false, 100);
	await publish(true, 100);
	const canceled = await User.findById(user._id).select('+stripe_subscription_id +stripe_subscription_event_at').lean();
	assert.equal(canceled.subscription_status, 'canceled');
	assert.equal(canceled.stripe_subscription_event_at, 100);
	assert.equal((await Tenant.findById(tenant._id).lean()).plan, 'free');

	// A delayed older active event must not republish pro.
	await publish(false, 90);
	assert.equal((await Tenant.findById(tenant._id).lean()).plan, 'free');
	assert.equal((await User.findById(user._id).lean()).subscription_status, 'canceled');

	// A Tenant write failure rolls back the User write in the same transaction.
	const original = Tenant.updateOne;
	Tenant.updateOne = async () => { throw new Error('tenant write failed'); };
	try {
		await assert.rejects(publish(false, 200), /tenant write failed/);
	} finally {
		Tenant.updateOne = original;
	}
	const afterRollback = await User.findById(user._id).select('+stripe_subscription_event_at').lean();
	assert.equal(afterRollback.subscription_status, 'canceled');
	assert.equal(afterRollback.stripe_subscription_event_at, 100);
});

test('concurrent free subscriptions share one persisted creation key', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = 'streamient_tracking_test_' + crypto.randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	const { secretKey, freePriceId } = config.stripe;
	t.after(async () => {
		Object.assign(config.stripe, { secretKey, freePriceId });
		await mongoose.connection.dropDatabase();
		await mongoose.disconnect();
	});
	Object.assign(config.stripe, { secretKey: 'test', freePriceId: 'price_free' });
	const user = await User.create({ email: 'tracking@example.invalid', name: 'Owner', password: 'integration-only', host_id: 'tracking', stripe_customer_id: 'cus_tracking' });
	const tenant = await Tenant.create({ owner: user._id, host_id: 'tracking', name: 'Tracking' });
	const keys = new Set();
	const stripe = { prices: monthlyPrices(0), subscriptions: {
		list: async () => ({ data: [] }),
		create: async (params, options) => {
			assert.equal(params.customer, 'cus_tracking');
			assert.ok(options.idempotencyKey);
			keys.add(options.idempotencyKey);
			return { id: 'sub_tracking' };
		},
	} };
	const results = await Promise.all(Array.from({ length: 6 }, () => ensureFreeSubscriptionForAccountHolder({ _id: user._id, stripe_customer_id: 'cus_tracking' }, tenant, { stripe })));
	assert.equal(keys.size, 1);
	assert.deepEqual(results, Array(6).fill('sub_tracking'));
	const stored = await User.findById(user._id).select('+stripe_free_subscription_id +stripe_free_subscription_attempt').lean();
	assert.equal(stored.stripe_free_subscription_id, 'sub_tracking');
	assert.equal(stored.stripe_free_subscription_attempt, undefined);
});

test('checkout apply cannot reactivate a canceled same subscription but applies a new one', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_billing_test_${crypto.randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([User.init(), Tenant.init()]);

	const tenant = await Tenant.create({ owner: new mongoose.Types.ObjectId(), host_id: 'checkout-host', name: 'Checkout', plan: 'pro' });
	const user = await User.create({
		_id: tenant.owner,
		email: 'checkout@example.invalid',
		name: 'Checkout',
		password: 'integration-only',
		is_active: true,
		host_id: 'checkout-host',
		tenant: tenant._id,
		stripe_subscription_id: 'sub_1',
		subscription_status: 'active',
	});

	const items = subscriptionItems(catalogPrice('team', 'year'));
	// The terminal deletion commits first.
	await runTransaction((session) => applySubscriptionPlanEvent({ id: 'sub_1', status: 'canceled', trial_end: null }, 500, { terminal: true, session }));

	// A checkout apply resumes from an older "active" snapshot for the SAME id:
	// it must not reactivate the canceled subscription and must not rewrite plan.
	const ignored = await applySubscriptionToUser(user._id, { items, id: 'sub_1', status: 'active', trial_end: null });
	assert.equal(ignored, null);
	assert.equal((await User.findById(user._id).select('+stripe_subscription_id').lean()).subscription_status, 'canceled');
	assert.equal((await Tenant.findById(tenant._id).lean()).plan, 'free');

	// A genuinely different subscription still applies over the canceled one.
	await Tenant.updateOne({ _id: tenant._id }, { $set: { limit_projects: 0, limit_users: 9, limit_ai_workflows_per_day: 25 } });
	const applied = await applySubscriptionToUser(user._id, { items, id: 'sub_2', status: 'active', trial_end: null });
	assert.ok(applied);
	const resubscribed = await User.findById(user._id).select('+stripe_subscription_id +stripe_subscription_event_at').lean();
	assert.equal(resubscribed.subscription_status, 'active');
	assert.equal(resubscribed.stripe_subscription_id, 'sub_2');
	assert.equal(resubscribed.stripe_subscription_event_at, undefined);
	const limits = async () => {
		const doc = await Tenant.findById(tenant._id).lean();
		return [doc.plan, doc.limit_projects, doc.limit_users, doc.limit_ai_workflows_per_day];
	};
	assert.deepEqual(await limits(), ['team', 0, 9, config.plans.team.aiDaily]);
	await runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_2', status: 'active', items }, 501, { session }));
	assert.deepEqual(await limits(), ['team', 0, 9, config.plans.team.aiDaily]);
	await runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_2', status: 'canceled' }, 502, { session, terminal: true }));
	assert.deepEqual(await limits(), ['free', 0, 9, 25]);
	await Tenant.updateOne({ _id: tenant._id }, { $set: { limit_projects: 1, limit_users: 0 } });
	const pro = subscriptionItems(catalogPrice('pro', 'month'));
	await applySubscriptionToUser(user._id, { items: pro, id: 'sub_3', status: 'active' });
	assert.deepEqual(await limits(), ['pro', 10, 3, 100]);
	const change = (items, at) => runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_3', status: 'active', items }, at, { session }));
	await change(items, 503);
	assert.deepEqual(await limits(), ['team', 0, 0, 300]);
	await change(pro, 504);
	assert.deepEqual(await limits(), ['pro', 10, 3, 100]);
	await Tenant.updateOne({ _id: tenant._id }, { $set: { ai_limit_override: true } });
	await change(items, 505);
	assert.deepEqual(await limits(), ['team', 0, 0, 100]);
	await runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_3', status: 'canceled' }, 506, { session, terminal: true }));
	assert.deepEqual(await limits(), ['free', 1, 0, 100]);
});

test('concurrent project creates cannot exceed the stored limit', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const { Project } = await import('../model/project.js');
	const { createProject } = await import('../services/project_service.js');
	const dbName = `streamient_quota_test_${crypto.randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([Tenant.init(), Project.init()]);
	const owner = new mongoose.Types.ObjectId();
	await Tenant.create({ owner, host_id: 'quota-host', name: 'Quota', limit_projects: 2 });
	const existing = await Project.create({ owner, host_id: 'quota-host', name: 'Existing' });
	const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createProject(owner, 'quota-host', { name: `Concurrent ${i}` }, { channel: 'api' }, { isHosted: true })));
	assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, results.map(r => r.reason?.message).join(', '));
	for (const result of results.filter((r) => r.status === 'rejected')) assert.equal(result.reason.code, 'ACCOUNT_LIMIT');
	assert.equal(await Project.countDocuments({ host_id: 'quota-host' }), 2);
	assert.ok(await Project.findById(existing._id));
});

test('concurrent team creates enforce quota and roll back new users', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
 assert.ok(process.env.MONGO_URI);
 const { TenantMember } = await import('../model/tenant_member.js');
 const { createTeamMember } = await import('../services/team_service.js');
 const dbName = `streamient_team_quota_test_${crypto.randomUUID().replaceAll('-', '')}`;
 await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
 t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
 await Promise.all([User.init(), Tenant.init(), TenantMember.init()]);
 const owner = await User.create({ email: 'owner@example.test', name: 'Owner', password: 'password123', is_active: true });
 await Tenant.create({ owner: owner._id, host_id: 'team-quota', name: 'Quota', limit_users: 2 });
 const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createTeamMember(owner._id, 'team-quota', { email: `member${i}@example.test`, name: `Member ${i}`, password: 'password123' }, { channel: 'api' }, { isHosted: true })));
 assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
 for (const result of results.filter(r => r.status === 'rejected')) assert.equal(result.reason.code, 'ACCOUNT_LIMIT');
 assert.equal(await TenantMember.countDocuments({ host_id: 'team-quota' }), 1);
 assert.equal(await User.countDocuments({}), 2);
});

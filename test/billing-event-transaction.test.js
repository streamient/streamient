import { items as subscriptionItems, monthlyPrices, catalogPrice } from './helpers/billing-prices.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';

import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { User } from '../model/user.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { Tenant, createTenant, migrateFreeUserLimit, migrateUnlimitedPlan, resolveActiveTenantContext } from '../modules/tenancy.js';
import { planTransitionUpdate, resolvePlanTenantLimits, resolveStoredTenantLimits } from '../modules/tenant_limits.js';
import { requireResourceQuota, startHostedTrial, workspaceAiDailyLimit } from '../services/subscription_access_service.js';
import { getAdminAccount, updateAdminAccount } from '../services/admin_account_service.js';
import { applyCheckoutSubscriptionPlan, applySubscriptionPlanEvent, applySubscriptionToUser, ensureFreeSubscriptionForAccountHolder } from '../services/billing_service.js';
import { runTrialLifecycle } from '../modules/scheduler.js';
import { createTeamMember, removeTeamMember } from '../services/team_service.js';

async function runTransaction(callback) {
	const session = await mongoose.connection.startSession();
	try {
		return await session.withTransaction(() => callback(session));
	} finally {
		await session.endSession();
	}
}

test('hosted trial grants, limits, expiry, and paid conversion share the real MongoDB state', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	const uri = new URL(process.env.MONGO_URI);
	assert.equal(uri.hostname, '127.0.0.1');
	const dbName = `streamient_billing_test_${crypto.randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(uri.href, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([User.init(), Tenant.init(), Project.init(), TenantMember.init()]);

	async function workspace(name, fields = {}) {
		const owner = new mongoose.Types.ObjectId();
		const tenant = await createTenant(owner, name, {}, { isHosted: true });
		await User.create({ _id: owner, email: `${name}@example.invalid`, name, password: 'integration-only', is_verified: true, is_active: true, host_id: tenant.host_id, tenant: tenant._id, ...fields });
		return tenant;
	}
	const pro = await workspace('pro-trial');
	const start = (tenant, plan, isHosted = true) => startHostedTrial({ host_id: tenant.host_id, owner: tenant.owner, selection: { plan, interval: 'year' }, isHosted });
	assert.equal(await start(pro, 'pro', false), 'unavailable');
	await TenantMember.create([pro.owner, ...Array.from({ length: 3 }, () => new mongoose.Types.ObjectId())].map(user => ({ host_id: pro.host_id, tenant: pro._id, user })));
	assert.equal(await start(pro, 'pro'), 'oversized');
	await TenantMember.deleteOne({ host_id: pro.host_id, user: { $ne: pro.owner } });
	const attempts = await Promise.all(Array.from({ length: 4 }, () => start(pro, 'pro')));
	assert.equal(attempts.filter(result => result === 'started').length, 1);
	assert.equal(await start(pro, 'team'), 'unavailable');
	const trial = await User.findById(pro.owner).lean();
	assert.equal(trial.hosted_trial.plan, 'pro');
	assert.equal(trial.hosted_trial.interval, 'year');
	assert.equal(+trial.hosted_trial.ends_at, +trial.trial_ends_at);
	assert.ok(Math.abs(+trial.hosted_trial.ends_at - Date.now() - 7 * 86400000) < 60000);
	assert.equal((await Tenant.findById(pro._id).lean()).plan, 'free');
	await assert.rejects(runTransaction(session => requireResourceQuota(pro.host_id, 'users', session)), { code: 'ACCOUNT_LIMIT', limit: 'users' });
	await Project.create(Array.from({ length: 10 }, (_, i) => ({ host_id: pro.host_id, owner: pro.owner, name: 'Project ' + i })));
	await assert.rejects(runTransaction(session => requireResourceQuota(pro.host_id, 'projects', session)), { code: 'ACCOUNT_LIMIT', limit: 'projects' });

	const legacyEnd = new Date(Date.now() + 60000);
	const legacy = await workspace('legacy-team', { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: legacyEnd });
	assert.equal(await start(legacy, 'pro'), 'unavailable');
	await runTransaction(session => requireResourceQuota(legacy.host_id, 'projects', session));
	const paid = { id: 'sub_local_trial', status: 'active', items: subscriptionItems(catalogPrice('team')) };
	const convert = (tenant, id) => runTransaction(session => applyCheckoutSubscriptionPlan(tenant.owner, { ...paid, id }, undefined, { session }));
	await convert(legacy, paid.id);
	assert.deepEqual((await User.findById(legacy.owner).lean()).hosted_trial, { plan: 'team', ends_at: legacyEnd });

	const expires = await workspace('expires');
	assert.equal(await start(expires, 'team'), 'started');
	const member = await createTeamMember(expires.owner, expires.host_id, { email: 'existing@example.invalid', name: 'Existing', password: 'integration-only' }, { channel: 'api' }, { isHosted: true });
	await Project.create({ host_id: expires.host_id, owner: expires.owner, name: 'Preserved project' });
	await User.updateOne({ _id: expires.owner }, { $set: { trial_ends_at: new Date(Date.now() - 1) } });
	await assert.rejects(runTransaction(session => requireResourceQuota(expires.host_id, 'users', session)), { code: 'ACCOUNT_LIMIT', limit: 'users' });
	await assert.rejects(runTransaction(session => requireResourceQuota(expires.host_id, 'projects', session)), { code: 'ACCOUNT_LIMIT', limit: 'projects' });
	const emails = [];
	let upgraded = false;
	const userModel = {
		find: async filter => {
			const users = await User.find(filter);
			if (!upgraded && users.some(user => user._id.equals(pro.owner))) {
				upgraded = true;
				await convert(pro, 'sub_pro_converted');
			}
			return users;
		},
		updateOne: (...args) => User.updateOne(...args),
	};
	const results = await runTrialLifecycle({ now: new Date(Date.now() + 8 * 86400000), userModel, sendExpiredEmail: async (email, _, __, plan) => { emails.push([email, plan]); return { accepted: [email] }; } });
	assert.equal(results.expired, 1);
	assert.deepEqual(emails, [['expires@example.invalid', 'Team']]);
	assert.equal((await User.findById(pro.owner).lean()).subscription_status, 'active');
	assert.deepEqual((await User.findById(pro.owner).lean()).hosted_trial, trial.hosted_trial);
	assert.equal((await Tenant.findById(pro._id).lean()).plan, 'team');
	assert.equal((await User.findById(expires.owner).lean()).subscription_status, 'trial_expired');
	assert.equal((await Tenant.findById(expires._id).lean()).plan, 'free');
	assert.equal((await resolveActiveTenantContext(member.user._id, String(expires._id))).activeTenant.role, 'member');
	assert.equal(await Project.countDocuments({ host_id: expires.host_id }), 1);
	assert.equal(await start(expires, 'pro'), 'unavailable');
	await removeTeamMember(expires.host_id, member._id, { role: 'owner', userId: expires.owner }, { channel: 'api' });
	assert.equal(await TenantMember.countDocuments({ host_id: expires.host_id, user: member.user._id }), 0);

	const renamed = await workspace('legacy-free-rename');
	await Tenant.updateOne({ _id: renamed._id }, { $set: { limit_users: 0 }, $unset: { user_limit_override: '' } });
	const account = await getAdminAccount(renamed._id, true);
	assert.deepEqual([account.limit_projects, account.limit_users, account.memberCount], [1, 1, 1]);
	const saved = await updateAdminAccount(renamed._id, {
		name: 'Renamed Free workspace', owner_name: account.owner.name, owner_email: account.owner.email,
		is_active: account.is_active, plan: account.plan, limit_projects: account.limit_projects, limit_users: account.limit_users,
	}, { isHosted: true });
	assert.deepEqual([saved.name, saved.limit_users], ['Renamed Free workspace', 1]);
	await assert.rejects(runTransaction(session => requireResourceQuota(renamed.host_id, 'users', session)), { code: 'ACCOUNT_LIMIT', limit: 'users' });
	assert.equal(await start(renamed, 'pro'), 'started');
	await runTransaction(session => requireResourceQuota(renamed.host_id, 'users', session));
	const proSubscription = { id: 'sub_renamed_free_pro', status: 'active', items: subscriptionItems(catalogPrice('pro')) };
	assert.ok(await runTransaction(session => applyCheckoutSubscriptionPlan(renamed.owner, proSubscription, undefined, { session })));
	const paidWorkspace = await Tenant.findById(renamed._id).lean();
	assert.deepEqual([paidWorkspace.plan, paidWorkspace.limit_projects, paidWorkspace.limit_users, paidWorkspace.user_limit_override], ['pro', 10, 3, false]);
});

test('subscription User/Tenant publication is atomic and cancellation wins ties', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_billing_test_${crypto.randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([User.init(), Tenant.init()]);

	const previousPaidSince = new Date('2026-01-01T00:00:00Z');
	const tenant = await Tenant.create({ owner: new mongoose.Types.ObjectId(), host_id: 'billing-host', name: 'Billing', plan: 'free', health_paid_since: previousPaidSince, health_initial_done: true });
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

	await runTransaction(session => applySubscriptionPlanEvent({ ...sub('active'), items: subscriptionItems(catalogPrice('team')) }, 80, { session }));
	const enrollment = () => Tenant.findById(tenant._id).select('+health_paid_since +health_initial_done').lean();
	const renewed = await enrollment();
	assert.ok(renewed.health_paid_since > previousPaidSince);
	assert.equal(renewed.health_initial_done, undefined);
	await Tenant.updateOne({ _id: tenant._id }, { $set: { health_initial_done: true } });
	const fail = tenantModel => runTransaction(session => applySubscriptionPlanEvent(sub('past_due'), 90, { session, tenantModel, paymentFailed: true }));
	await assert.rejects(fail({ updateOne: async () => ({ matchedCount: 0 }) }), /Billing owner is unavailable/);
	assert.equal((await User.findById(user._id).lean()).subscription_status, 'active');
	assert.equal((await Tenant.findById(tenant._id).lean()).plan, 'team');
	await fail(Tenant);
	assert.equal(await publish(false, 89), null);
	assert.equal((await User.findById(user._id).lean()).subscription_status, 'past_due');
	const pro = await enrollment();
	assert.equal(pro.plan, 'pro');
	assert.deepEqual(pro.health_paid_since, renewed.health_paid_since);
	assert.equal(pro.health_initial_done, true);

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
	const enrolled = await Tenant.findById(tenant._id).select('+health_paid_since').lean();
	assert.ok(enrolled.health_paid_since instanceof Date);
	assert.equal((await Tenant.findById(tenant._id).lean()).health_paid_since, undefined);
	await runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_2', status: 'active', items }, 501, { session }));
	assert.deepEqual(await limits(), ['team', 0, 9, config.plans.team.aiDaily]);
	await runTransaction(session => applySubscriptionPlanEvent({ id: 'sub_2', status: 'canceled' }, 502, { session, terminal: true }));
	assert.deepEqual(await limits(), ['free', 0, 9, 25]);
	await updateAdminAccount(tenant._id, { limit_projects: 1, limit_users: resolvePlanTenantLimits('free').limit_users }, { getAccount: async () => ({}) });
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
	assert.deepEqual(await limits(), ['free', 1, resolvePlanTenantLimits('free').limit_users, 100]);
});

test('custom limits survive migration, plan changes and renewals until reset', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const isHosted = config.isHosted;
	config.isHosted = true;
	t.after(() => { config.isHosted = isHosted; });
	const dbName = 'streamient_billing_test_' + crypto.randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const create = (host_id, fields) => Tenant.create({ owner: new mongoose.Types.ObjectId(), name: host_id, host_id, ...fields });
	const change = (host_id, plan) => Tenant.findOneAndUpdate({ host_id }, planTransitionUpdate(plan), { updatePipeline: true, returnDocument: 'after' }).select('+billing_free_limits').lean();
	const defaults = { pro: 130, team: 400 };
	const newFree = await createTenant(new mongoose.Types.ObjectId(), 'New Free');
	assert.equal(newFree.limit_users, 1);
	const adminFree = await createTenant(newFree.owner, 'Admin Free', { limit_users: 0 });
	assert.equal(adminFree.user_limit_override, true);
	await runTransaction(session => requireResourceQuota(adminFree.host_id, 'users', session));
	await updateAdminAccount(adminFree._id, { limit_users: 1 }, { getAccount: async () => ({}) });
	await assert.rejects(runTransaction(session => requireResourceQuota(adminFree.host_id, 'users', session)), { code: 'ACCOUNT_LIMIT' });
	const editPlan = plan => updateAdminAccount(newFree._id, { plan }, { getAccount: async () => ({}) });
	await editPlan('pro');
	const initial = await Tenant.findById(newFree._id).select('+health_paid_since +health_initial_done').lean();
	assert.equal(initial.limit_users, 3);
	assert.ok(initial.health_paid_since instanceof Date);
	assert.equal(initial.health_initial_done, undefined);
	await editPlan('free');
	assert.equal((await Tenant.findById(newFree._id).lean()).limit_users, 1);
	await create('unlimited', { plan: 'pro', limit_projects: 0, limit_users: 0, limit_ai_workflows_per_day: 0 });
	await create('legacy-zero', { plan: 'pro', limit_projects: 0, limit_users: 0, limit_ai_workflows_per_day: 0, billing_free_limits: { limit_projects: 0, limit_ai_workflows_per_day: 0 } });
	await create('custom', { plan: 'pro', limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 300 });
	await create('old-free', { plan: 'pro', limit_projects: 1, limit_users: 5, limit_ai_workflows_per_day: 25 });
	await create('free', { plan: 'free', limit_ai_workflows_per_day: 100 });
	await create('default-zero', { limit_users: 0 });
	await create('default-five', { limit_users: 5 });
	await create('explicit-five', { limit_users: 5, user_limit_override: true });
	await create('snapshot-five', { limit_users: 5, billing_free_limits: { limit_users: 5 } });
	await create('snapshot-one', { limit_users: 1, billing_free_limits: { limit_users: 1 } });
	await runTransaction(session => requireResourceQuota('snapshot-five', 'users', session));
	await create('custom-five', { limit_users: 5, limit_projects: 2 });
	await create('explicit-zero', { limit_users: 0, user_limit_override: true });
	await migrateFreeUserLimit();
	assert.equal((await Tenant.findOne({ host_id: 'default-five' }).lean()).limit_users, 0);
	assert.equal((await change('default-five', 'pro')).limit_users, 3);
	assert.equal((await change('default-five', 'free')).limit_users, 1);
	const editedOldFree = await create('edited-old-default', { limit_users: 0 });
	await updateAdminAccount(editedOldFree._id, { limit_projects: 2 }, { getAccount: async () => ({}) });
	await assert.rejects(runTransaction(session => requireResourceQuota(editedOldFree.host_id, 'users', session)), { code: 'ACCOUNT_LIMIT' });
	await create('late-custom-five', { limit_users: 5 });
	await create('legacy-custom-one', { limit_users: 1 });
	await migrateFreeUserLimit();
	await runTransaction(session => requireResourceQuota('late-custom-five', 'users', session));
	await assert.rejects(runTransaction(session => requireResourceQuota('legacy-custom-one', 'users', session)), { code: 'ACCOUNT_LIMIT' });
	await migrateUnlimitedPlan();
	for (const host_id of ['unlimited', 'old-free', 'custom']) {
		const migrated = await Tenant.findOne({ host_id }).lean();
		assert.equal(migrated.plan, 'team');
		assert.equal(await workspaceAiDailyLimit(migrated, null, defaults), host_id === 'custom' ? 300 : 400);
	}
	assert.deepEqual(resolveStoredTenantLimits(await change('legacy-zero', 'free')), { limit_projects: 0, limit_users: 1, limit_ai_workflows_per_day: 0 });
	assert.equal((await change('default-zero', 'pro')).limit_users, 3);
	assert.equal((await change('default-zero', 'free')).limit_users, 1);
	for (const [host, limit] of [['explicit-five', 5], ['snapshot-five', 5], ['snapshot-one', 1], ['legacy-custom-one', 1], ['custom-five', 5], ['late-custom-five', 5], ['explicit-zero', 0]]) {
		assert.equal((await change(host, 'team')).limit_users, limit);
		assert.equal((await change(host, 'free')).limit_users, limit);
	}
	assert.equal((await Tenant.findOne({ host_id: 'free' }).lean()).ai_limit_override, true);
	assert.equal(await workspaceAiDailyLimit(await change('free', 'pro'), null, defaults), 100);
	await migrateUnlimitedPlan();
	assert.equal((await Tenant.findOne({ host_id: 'free' }).lean()).plan, 'pro');

	await create('no-snapshot', { plan: 'team', limit_projects: 10, limit_users: 3 });
	await create('snapshot', { plan: 'team', limit_projects: 10, limit_users: 3, billing_free_limits: resolvePlanTenantLimits('free') });
	for (const host of ['custom', 'no-snapshot', 'snapshot']) {
		const intermediate = await change(host, 'pro');
		assert.equal(intermediate.project_limit_override, true);
		assert.equal(intermediate.user_limit_override, true);
		await change(host, 'pro');
		assert.deepEqual(resolveStoredTenantLimits(await change(host, 'team')), { limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 300 });
	}

	const reset = await create('reset', { plan: 'free', limit_ai_workflows_per_day: 50 });
	assert.equal((await change('reset', 'pro')).limit_ai_workflows_per_day, 50);
	await Tenant.updateOne({ _id: reset._id }, { $set: { 'billing_free_limits.limit_ai_workflows_per_day': 50 } });
	await updateAdminAccount(reset._id, { limit_ai_workflows_per_day: 100 }, { getAccount: async () => ({}) });
	const renewal = await change('reset', 'pro');
	assert.equal(renewal.billing_free_limits, undefined);
	assert.equal(await workspaceAiDailyLimit(renewal, null, defaults), 130);
	assert.deepEqual(resolveStoredTenantLimits(await change('reset', 'free')), resolvePlanTenantLimits('free'));
});

test('concurrent project creates cannot exceed the stored limit', { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const { Project } = await import('../model/project.js');
	const { createProject } = await import('../services/project_service.js');
	// Socket notifications must not outlive this test's temporary database.
	const adapter = config.socketIO.adapter;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.socketIO.adapter = adapter; });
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

 const tenant = await Tenant.create({ owner: owner._id, host_id: 'trial-quota', name: 'Trial quota', limit_users: 0 });
 await User.updateOne({ _id: owner._id }, { $set: { host_id: tenant.host_id, tenant: tenant._id, is_verified: true } });
 const add = (email, isHosted = true) => createTeamMember(owner._id, tenant.host_id, { email, name: 'Trial member', password: 'integration-only' }, { channel: 'api' }, { isHosted });
 await assert.rejects(add('free-blocked@example.test'), { code: 'ACCOUNT_LIMIT' });
 assert.equal(await startHostedTrial({ host_id: tenant.host_id, owner: owner._id, selection: { plan: 'pro' }, isHosted: true }), 'started');
 const trialAdds = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => add(`trial${i}@example.test`)));
 assert.equal(trialAdds.filter(result => result.status === 'fulfilled').length, 2);
 for (const result of trialAdds.filter(result => result.status === 'rejected')) assert.equal(result.reason.code, 'ACCOUNT_LIMIT');
 assert.equal((await resolveActiveTenantContext(String(owner._id), String(tenant._id))).activeTenant.role, 'owner');
 assert.equal(await TenantMember.countDocuments({ host_id: tenant.host_id }), 3);
 await assert.rejects(add(results.find(result => result.status === 'fulfilled').value.user.email), { code: 'ACCOUNT_LIMIT' });
 await add('self-hosted@example.test', false);
 assert.equal(await TenantMember.countDocuments({ host_id: tenant.host_id }), 4);
});

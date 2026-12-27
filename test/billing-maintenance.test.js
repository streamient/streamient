import { monthlyPrices } from './helpers/billing-prices.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pug from 'pug';
import config from '../config.js';
import { runScheduledSync } from '../services/git_sync_service.js';
import { GitRepo } from '../model/git_repo.js';
import { checkCloudPrice } from '../modules/stripe.js';
import { Tenant } from '../modules/tenancy.js';
import { User } from '../model/user.js';
import { mockTenantWork } from './helpers/tenant-work.js';
import router from '../routes/billing.js';
import { renewIntroPrice, restoreFreeTracking } from '../services/billing_maintenance_service.js';

test('a complimentary Unlimited owner cannot open a second subscription', async t => {
	const checkout = router.stack.find(layer => layer.route?.path === '/billing/checkout').route.stack[0].handle;
	const lookup = t.mock.method(Tenant, 'exists', async filter => {
		assert.equal(filter.plan, 'free');
		assert.equal(filter.owner, 'owner');
		assert.equal(filter.host_id, 'host');
		return null;
	});
	const req = { billingUser: {}, isHosted: true, host_id: 'host', userId: 'owner' };
	const res = { redirect: path => path };
	assert.equal(await checkout(req, res), '/settings/subscription');
	req.isHosted = false;
	assert.equal(await checkout(req, res), '/settings/subscription');
	assert.equal(lookup.mock.callCount(), 1);
});

test('subscription settings distinguish stale status, current plan, role and verification', () => {
	const render = pug.compileFile('views/ajax/section/settings/_subscription_content.pug');
	const data = { billing_user: { subscription_status: 'active' }, user: {}, plan: 'free', account_limits: { limit_projects: 1, limit_users: 0, limit_ai_workflows_per_day: 25 }, can_upgrade: true, can_manage_billing: true };
	assert.match(render(data), /Upgrade to Unlimited for \$49\/month/);
	assert.match(render(data), /first 3 years/);
	assert.doesNotMatch(render({ ...data, billing_user: { stripe_intro_ends_at: 100 } }), /\$49/);
	const returning = render({ ...data, billing_user: { subscription_status: 'canceled', stripe_subscription_id: 'sub_old' } });
	assert.doesNotMatch(returning, /\$49|first 3 years/);
	assert.match(returning, /Check your Unlimited price/);
	assert.doesNotMatch(render({ ...data, can_manage_billing: false }), /billing\/(checkout|portal)/);
	assert.doesNotMatch(render({ ...data, user: { verification_expires_at: new Date() } }), /billing\/(checkout|portal)/);
	assert.match(render({ ...data, plan: 'pro', has_managed_subscription: true }), /billing\/portal/);
	assert.match(render({ ...data, plan: 'pro', has_managed_subscription: true, billing_user: { subscription_status: 'past_due' } }), /payment details/);
});

test('the first 36 invoices stay at the introductory price and only an eligible renewal uses the catalog price', async t => {
	const pro = config.stripe.proPriceId;
	config.stripe.proPriceId = 'intro';
	t.after(() => { config.stripe.proPriceId = pro; });
	const anniversary = Date.UTC(2030, 0, 1) / 1000;
	const now = anniversary - 3600;
	const price = { id: 'intro', product: 'unlimited', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' }, billing_scheme: 'per_unit' };
	const item = { id: 'si', quantity: 1, price, current_period_end: anniversary };
	const sub = { id: 'sub', status: 'active', customer: 'cus', start_date: Date.UTC(2027, 0, 1) / 1000, metadata: { host_id: 'host', streamient_user_id: 'user' }, items: { data: [item] } };
	const owner = { _id: 'user', host_id: 'host' };
	t.mock.method(User, 'findOne', filter => ({ select() { return this; }, lean: async () => filter.stripe_subscription_id === 'sub' && filter.stripe_customer_id === 'cus' && filter.subscription_status === 'active' && owner }));
	t.mock.method(Tenant, 'exists', async filter => filter.owner === 'user' && filter.host_id === 'host' && filter.plan === 'pro' && filter.is_active);
	const update = t.mock.fn();
	let standard = { ...price, id: 'standard', lookup_key: 'streamient_unlimited_monthly', unit_amount: 9900 };
	const stripe = { subscriptions: { update }, prices: { list: async params => { assert.deepEqual(params.lookup_keys, ['streamient_unlimited_monthly']); return { data: [standard] }; } } };
	for (const changes of [{ cancel_at_period_end: true }, { schedule: 'schedule' }, { id: 'other' }, { customer: 'other' }, { metadata: { host_id: 'other' } }, { metadata: { streamient_user_id: 'other' } }, { metadata: { kumbukum_user_id: 'other' } }, { items: { data: [item, item] } }, { start_date: sub.start_date + 1 }]) await renewIntroPrice({ ...sub, ...changes }, stripe, now);
	await renewIntroPrice(sub, stripe, now - 864000);
	assert.equal(update.mock.callCount(), 0);
	await renewIntroPrice({ ...sub, start_date: now, metadata: { ...sub.metadata, streamient_intro_end: String(anniversary) } }, stripe, now);
	assert.deepEqual(update.mock.calls[0].arguments, ['sub', { items: [{ id: 'si', price: 'standard', quantity: 1 }], proration_behavior: 'none' }, { idempotencyKey: 'streamient-renew-sub-' + anniversary }]);
	await renewIntroPrice({ ...sub, metadata: {} }, stripe, now);
	owner.stripe_intro_ends_at = anniversary;
	await renewIntroPrice({ ...sub, start_date: now, metadata: undefined }, stripe, now);
	assert.equal(update.mock.callCount(), 3);
	for (standard of [null, { ...price, id: 'foreign', product: 'other' }]) await assert.rejects(renewIntroPrice(sub, stripe, now), /standard monthly price/);
	assert.equal(update.mock.callCount(), 3);
});

test('repair only verified Free owners without other live subscriptions and clear stale active after tracking succeeds', async t => {
	t.after(mockTenantWork());
	const prev = { ...config.stripe };
	Object.assign(config.stripe, { secretKey: 'test', freePriceId: 'free' });
	t.after(() => Object.assign(config.stripe, prev));
	const tenant = { plan: 'free', is_active: true, host_id: 'host', owner: 'owner' };
	const user = { _id: 'owner', is_verified: true, is_active: true, host_id: 'host', stripe_customer_id: 'host', subscription_status: 'active' };
	const create = t.mock.fn(async () => ({ id: 'tracking' }));
	let data = [{ id: 'unrelated', status: 'active' }];
	const stripe = { prices: monthlyPrices(0), customers: { retrieve: async () => ({ id: 'host' }) }, subscriptions: { list: async () => ({ data }), create } };
	const clear = t.mock.method(User, 'updateOne', async () => ({}));
	t.mock.method(User, 'findOneAndUpdate', () => ({ select() { return this; }, lean: async () => ({ ...user, stripe_free_subscription_attempt: { key: 'key', params: { customer: 'host', items: [{ price: 'free' }] } } }) }));
	await restoreFreeTracking(user, tenant, stripe);
	data = [];
	await restoreFreeTracking({ ...user, is_verified: false }, tenant, stripe);
	await restoreFreeTracking(user, { ...tenant, plan: 'pro' }, stripe);
	assert.equal(create.mock.callCount(), 0);
	await restoreFreeTracking(user, tenant, stripe);
	await restoreFreeTracking(user, tenant, stripe);
	assert.equal(create.mock.callCount(), 1);
	assert.equal(clear.mock.calls[0].arguments[0].stripe_subscription_id, null);
	assert.equal(clear.mock.calls[0].arguments[1].$set.subscription_status, 'incomplete');
});

test('a hosted downgrade pauses scheduled Git sync without losing repository settings', async t => {
	const before = config.isHosted;
	config.isHosted = true;
	t.after(() => { config.isHosted = before; });
	const owner = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(0) };
	const repos = [{ host_id: 'host', enabled: true }, { host_id: 'host', enabled: true }];
	t.mock.method(GitRepo, 'find', () => ({ lean: async () => repos }));
	const lookup = t.mock.method(Tenant, 'findOne', () => ({ select() { return this; }, populate() { return this; }, lean: async () => ({ plan: 'free', owner }) }));
	assert.deepEqual(await runScheduledSync(), { checked: 2, due: 0, synced: 0, failed: 0 });
	assert.equal(lookup.mock.callCount(), 1);
	assert.ok(repos.every(repo => repo.enabled));
});

test('a mismatched price cannot charge a Free customer or start a full-price checkout', async () => {
	await assert.rejects(checkCloudPrice({ prices: monthlyPrices(4900) }, 'wrong', 0), /Invalid Streamient/);
	await assert.rejects(checkCloudPrice({ prices: monthlyPrices(9900) }, 'wrong', 4900), /Invalid Streamient/);
});

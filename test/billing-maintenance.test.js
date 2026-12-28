import { monthlyPrices, items, catalogPrice, price } from './helpers/billing-prices.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import pug from 'pug';
import { resolvePlanTenantLimits } from '../modules/tenant_limits.js';
import config from '../config.js';
import { runScheduledSync } from '../services/git_sync_service.js';
import { GitRepo } from '../model/git_repo.js';
import { checkFreePrice, checkoutPrice, paidSubscriptionPlan } from '../modules/stripe.js';
import { Tenant } from '../modules/tenancy.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { User } from '../model/user.js';
import { mockTenantWork } from './helpers/tenant-work.js';
import router from '../routes/billing.js';
import { restoreFreeTracking } from '../services/billing_maintenance_service.js';

test('a complimentary paid owner cannot open a second subscription', async t => {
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

test('checkout rejects unknown requests and checks Pro capacity before contacting Stripe', async t => {
	const checkout = router.stack.find(layer => layer.route?.path === '/billing/checkout').route.stack[0].handle;
	t.mock.method(Tenant, 'exists', async () => true);
	const req = { billingUser: {}, isHosted: true, host_id: 'host', userId: 'owner' };
	const res = { redirect: path => path, status(code) { assert.equal(code, 409); return this; }, render: (_view, data) => data.message };
	for (const query of [{}, { plan: 'free' }, { plan: ['team'] }, { plan: 'pro', interval: 'quarter' }]) assert.equal(await checkout({ ...req, query }, res), '/settings/subscription');
	let projects = 10;
	let members = 3;
	t.mock.method(Project, 'countDocuments', async filter => {
		assert.deepEqual(filter, { host_id: 'host', is_active: true });
		return projects;
	});
	t.mock.method(TenantMember, 'countDocuments', async filter => {
		assert.deepEqual(filter, { host_id: 'host', user: { $ne: 'owner' } });
		return members;
	});
	assert.match(await checkout({ ...req, query: { plan: 'pro' } }, res), /3 members/);
	projects++;
	members--;
	assert.match(await checkout({ ...req, query: { plan: 'pro', interval: 'year' } }, res), /10 active projects/);
});

test('subscription settings distinguish stale status, current plan, role and verification', () => {
	const render = pug.compileFile('views/ajax/section/settings/_subscription_content.pug');
	const plan_limits = Object.fromEntries(['free', 'pro', 'team'].map(plan => [plan, resolvePlanTenantLimits(plan)]));
	const data = { billing_user: { subscription_status: 'active' }, user: {}, plan: 'free', account_limits: plan_limits.free, can_upgrade: true, can_manage_billing: true, can_choose_pro: true, billing_currency: 'usd', plan_limits, plan_prices: config.plans };
	assert.match(render(data), /Subscribe to Pro monthly/);
	const returning = render({ ...data, billing_user: { subscription_status: 'canceled', stripe_subscription_id: 'sub_old', stripe_intro_ends_at: 100 } });
	assert.doesNotMatch(returning, /\$49|first 3 years/);
	assert.match(returning, /Subscribe to Team annually/);
	assert.doesNotMatch(render({ ...data, can_manage_billing: false }), /billing\/(checkout|portal)/);
	assert.doesNotMatch(render({ ...data, user: { verification_expires_at: new Date() } }), /billing\/(checkout|portal)/);
	assert.match(render({ ...data, plan: 'pro', has_managed_subscription: true }), /billing\/portal/);
	assert.match(render({ ...data, plan: 'pro', has_managed_subscription: true, billing_user: { subscription_status: 'past_due' } }), /payment details/);
});

test('development passes the deployment region through to Stripe at startup', () => {
	const compose = parse(readFileSync(new URL('../compose.yml', import.meta.url), 'utf8'), { merge: true });
	assert.equal(compose.services.app.environment.APP_LOCATION, '${APP_LOCATION:-${STREAMIENT_APP_LOCATION:-us}}');
	for (const [APP_LOCATION, STREAMIENT_APP_LOCATION, expected] of [['', '', 'usd'], ['EU', '', 'eur'], ['', 'eu', 'eur'], ['us', 'eu', 'usd']]) {
		const script = "import config from './config.js'; process.stdout.write(config.stripe.currency)";
		const currency = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('../', import.meta.url), env: { APP_LOCATION, STREAMIENT_APP_LOCATION }, encoding: 'utf8' });
		assert.equal(currency, expected);
	}
});

test('checkout and webhook prices agree for each currency, plan and interval', async t => {
	const previous = { ...config.stripe };
	t.after(() => Object.assign(config.stripe, previous));
	for (const currency of ['usd', 'eur']) {
		config.stripe.currency = currency;
		await checkFreePrice({ prices: { retrieve: async id => price(id, 0, 'month', currency) } }, 'free');
		for (const plan of ['pro', 'team']) for (const interval of ['month', 'year']) {
			const expected = catalogPrice(plan, interval, currency);
			const stripe = { prices: { list: async params => {
				assert.deepEqual(params, { active: true, lookup_keys: [expected.lookup_key], limit: 1 });
				return { data: [expected] };
			} } };
			assert.equal(await checkoutPrice(stripe, plan, interval), expected);
			assert.equal(paidSubscriptionPlan(items(expected)), plan);
		}
	}
});

test('checkout and webhook reject malformed, mispriced, unrelated or multiple items', async t => {
	const previous = { ...config.stripe };
	t.after(() => Object.assign(config.stripe, previous));
	Object.assign(config.stripe, { freePriceId: 'free', proPriceId: 'legacy', currency: 'usd' });
	const pro = catalogPrice();
	const renewal = { ...price('old', 9900), lookup_key: 'streamient_unlimited_monthly' };
	assert.equal(paidSubscriptionPlan(items(renewal)), 'team');
	await assert.rejects(checkoutPrice({ prices: { list: async () => ({ data: [renewal] }) } }, 'team', 'month'), /Invalid Streamient/);
	const item = items().data[0];
	for (const invalid of [{ data: [item, item] }, { data: [item], has_more: true }, { data: [{ ...item, quantity: 2 }] }, { data: [{ price: pro }] }]) assert.equal(paidSubscriptionPlan(invalid), undefined);
	for (const change of [{ id: 'free' }, { id: 'legacy' }, { active: false }, { unit_amount: 1499 }, { type: 'one_time' }, { currency: 'eur' }, { lookup_key: 'unrelated' }, { billing_scheme: 'tiered' }, { transform_quantity: {} }, { recurring: null }, ...[{ interval: 'year' }, { interval_count: 2 }, { usage_type: 'metered' }].map(fields => ({ recurring: { ...pro.recurring, ...fields } }))]) {
		const invalid = { ...pro, ...change };
		assert.equal(paidSubscriptionPlan(items(invalid)), undefined);
		await assert.rejects(checkoutPrice({ prices: { list: async () => ({ data: [invalid] }) } }, 'pro', 'month'), /Invalid Streamient/);
	}
	for (const args of [['free', 'month'], [['team'], 'month'], ['pro', 'day'], ['team', ['year']]]) await assert.rejects(checkoutPrice({}, ...args), /Invalid Streamient/);
	await assert.rejects(checkoutPrice({ prices: { list: async () => ({ data: [] }) } }, 'pro', 'month'), /Invalid Streamient/);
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

test('a mismatched price cannot charge a Free customer', async () => {
	await assert.rejects(checkFreePrice({ prices: monthlyPrices(4900) }, 'wrong'), /Invalid Streamient/);
});

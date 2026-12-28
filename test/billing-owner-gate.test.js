import { items, price } from './helpers/billing-prices.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { requireBillingOwner } from '../routes/billing.js';

function makeReq(role, acceptsHtml) {
	return { memberRole: role, accepts: (type) => acceptsHtml && type === 'html' };
}

describe('billing owner-only gate', () => {
	it('allows the account owner', () => {
		let next = false;
		requireBillingOwner(makeReq('owner', true), {}, () => { next = true; });
		assert.equal(next, true);
	});

	it('denies impersonated billing changes', () => {
		const req = { ...makeReq('owner', true), session: { impersonating: true } };
		requireBillingOwner(req, { redirect: path => assert.equal(path, '/settings/subscription') }, () => assert.fail('impersonated owner'));
	});

	it('denies an ordinary member and redirects HTML to subscription settings', () => {
		let next = false;
		const res = { location: undefined, redirect(value) { this.location = value; } };
		requireBillingOwner(makeReq('member', true), res, () => { next = true; });
		assert.equal(next, false);
		assert.equal(res.location, '/settings/subscription');
	});

	it('denies an admin with a 403 for JSON', () => {
		let next = false;
		const res = { statusCode: undefined, body: undefined, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
		requireBillingOwner(makeReq('admin', false), res, () => { next = true; });
		assert.equal(next, false);
		assert.equal(res.statusCode, 403);
		assert.equal(res.body.code, 'billing_owner_required');
	});

	it('is wired into the billing route chain after browser auth and before checkout', () => {
		const source = readFileSync(new URL('../routes/billing.js', import.meta.url), 'utf8');
		const webhookIndex = source.indexOf("'/billing/webhook'");
		const gateIndex = source.indexOf("router.use('/billing', requireAuth, requireTenant, requireBrowserSession, requireBillingOwner");
		const checkoutIndex = source.indexOf("router.get('/billing/checkout'");

		assert.ok(webhookIndex >= 0);
		assert.ok(gateIndex > webhookIndex);
		assert.ok(checkoutIndex > gateIndex);
	});
});
it('serializes trial grants against quota changes and checks paid and trial history in the grant write', async (t) => {
	const { default: router } = await import('../routes/billing.js');
	const { default: mongoose } = await import('../model/mongoose.js');
	const { User } = await import('../model/user.js');
	const { Project } = await import('../model/project.js');
	const { Tenant } = await import('../modules/tenancy.js');
	const { TenantMember } = await import('../model/tenant_member.js');
	const route = router.stack.find(layer => layer.route?.path === '/billing/trial').route.stack[0].handle;
	const req = { host_id: 'host', userId: 'owner', isHosted: true, body: { plan: 'pro', interval: 'year' } };
	const run = (changes = {}) => route({ ...req, ...changes }, { redirect: path => path, status: status => ({ render: () => status }) });
	const session = {};
	let eligibleTenant = true;
	const lock = t.mock.method(Tenant, 'findOneAndUpdate', (filter, update, opts) => {
		assert.deepEqual(filter, { host_id: 'host', owner: 'owner', plan: 'free', is_active: true, 'deletion.requested_at': null });
		assert.deepEqual(update, { $inc: { __v: 1 } });
		assert.equal(opts.session, session);
		return { select() { return this; }, lean: async () => eligibleTenant ? { owner: 'owner' } : null };
	});
	t.mock.method(mongoose.connection, 'transaction', callback => callback(session));
	let projects = 11;
	let otherMembers = 2;
	const lockedCount = count => ({ session(value) { assert.equal(value, session); return this; }, read(value) { assert.equal(value, 'primary'); return count; } });
	t.mock.method(Project, 'countDocuments', filter => {
		assert.deepEqual(filter, { host_id: 'host', is_active: true });
		return lockedCount(projects);
	});
	t.mock.method(TenantMember, 'countDocuments', filter => {
		assert.deepEqual(filter, { host_id: 'host', user: { $ne: 'owner' } });
		return lockedCount(otherMembers);
	});
	let matchedCount = 0;
	const update = t.mock.method(User, 'updateOne', async (filter, change, options) => {
		assert.deepEqual(filter, {
			_id: 'owner', host_id: 'host', is_verified: true, is_active: true, verification_expires_at: null,
			subscription_status: { $in: ['incomplete', null] }, stripe_subscription_id: null, trial_ends_at: null,
			trial_locked_at: null, trial_source: { $ne: 'no_card' }, hosted_trial: null,
		});
		assert.equal(options.session, session);
		assert.equal(change.$set.trial_source, 'no_card');
		assert.equal(change.$set.hosted_trial.ends_at, change.$set.trial_ends_at);
		return { matchedCount };
	});
	assert.equal(await run({ isHosted: false }), '/settings/subscription');
	assert.equal(await run({ body: { plan: ['pro'] } }), '/settings/subscription');
	assert.equal(lock.mock.callCount(), 0);
	assert.equal(await run(), 409);
	projects = 10;
	otherMembers = 3;
	assert.equal(await run(), 409);
	assert.equal(update.mock.callCount(), 0);
	otherMembers = 2;
	assert.equal(await run(), '/settings/subscription');
	matchedCount = 1;
	assert.equal(await run(), '/dashboard?trial=started');
	const fields = update.mock.calls.at(-1).arguments[1].$set;
	assert.deepEqual(fields.hosted_trial, { plan: 'pro', interval: 'year', ends_at: fields.trial_ends_at });
	matchedCount = 0;
	assert.equal(await run({ body: { plan: 'team' } }), '/settings/subscription');
	eligibleTenant = false;
	assert.equal(await run({ body: { plan: 'team' } }), '/settings/subscription');
	assert.equal(update.mock.callCount(), 3);
});

it('requires the actual host owner and blocks pending signups before any billing action', async (t) => {
	const { default: router } = await import('../routes/billing.js');
	const { User } = await import('../model/user.js');
	const { Tenant } = await import('../modules/tenancy.js');
	const checkout = router.stack.findIndex(layer => layer.route?.path === '/billing/checkout');
	const gate = router.stack[checkout - 1].handle;
	const user = { _id: 'owner', host_id: 'host' };
	t.mock.method(Tenant, 'findOne', () => ({ select() { return this; }, lean: async () => ({ owner: user._id }) }));
	t.mock.method(User, 'findById', () => ({ select: async fields => { assert.ok(fields.split(' ').includes('verification_expires_at')); return user; } }));
	const run = (userId = 'owner') => gate({ host_id: 'host', userId }, { redirect: path => path }, () => 'allowed');
	assert.equal(await run('member'), '/login');
	assert.equal(await run(), 'allowed');
	user.verification_expires_at = new Date();
	assert.equal(await run(), '/dashboard');
	user.is_verified = true;
	assert.equal(await run(), '/dashboard');
	delete user.verification_expires_at;
	assert.equal(await run(), 'allowed');
	user.host_id = 'another';
	assert.equal(await run(), '/login');
});

it('limits the customer portal to the matching paid subscription, including linked legacy prices', async t => {
	const { default: config } = await import('../config.js');
	const old = config.stripe.proPriceId;
	config.stripe.proPriceId = 'legacy';
	t.after(() => { config.stripe.proPriceId = old; });
	const { createPortalSession, hasManagedSubscription } = await import('../services/billing_service.js');
	const user = { _id: 'owner', host_id: 'host', stripe_customer_id: 'cus_1', subscription_status: 'active' };
	const paid = { id: 'sub_1', status: 'active', customer: 'cus_1', items: items({ ...price('legacy', 4900, 'month', 'usd'), product: 'unlimited' }) };
	let subscriptions = [paid];
	let created = 0;
	const stripe = {
		subscriptions: { list: async () => ({ data: subscriptions, has_more: false }) },
		billingPortal: { sessions: { create: async () => { created++; return { url: 'portal' }; } } },
	};
	const open = () => createPortalSession(user, { stripe, userModel: {} });
	assert.equal(hasManagedSubscription(user), false);
	await assert.rejects(open(), { code: 'billing_conflict' });
	user.stripe_subscription_id = 'sub_1';
	assert.equal(hasManagedSubscription(user), true);
	assert.equal(await open(), 'portal');
	const previous = { ...paid, id: 'old', status: 'canceled', items: { data: [{ price: { product: 'unlimited', unit_amount: 9900 } }] } };
	subscriptions = [previous, paid];
	assert.equal(await open(), 'portal');
	for (subscriptions of [[paid, { ...previous, items: { data: [{ price: { product: 'foreign' } }] } }], [], [paid, { ...paid, id: 'other' }], [{ ...paid, customer: 'other' }], [{ ...paid, status: 'canceled' }], [{ ...paid, metadata: { host_id: 'other' } }], [{ ...paid, items: { data: [{ price: { unit_amount: 0 } }] } }]]) {
		await assert.rejects(open(), { code: 'billing_conflict' });
	}
	assert.equal(created, 2);
});

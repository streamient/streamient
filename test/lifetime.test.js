import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import adminRoutes from '../routes/admin.js';
import billingRoutes from '../routes/billing.js';
import { randomUUID } from 'node:crypto';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { LifetimePilot } from '../model/lifetime_pilot.js';
import { Tenant, accountWork } from '../modules/tenancy.js';
import { User } from '../model/user.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { getStripe } from '../modules/stripe.js';
import { updateAdminAccount } from '../services/admin_account_service.js';
import { buildCheckoutSessionParams, createCheckoutSession, handleWebhook, fulfillCheckoutSession } from '../services/billing_service.js';
import { canStartHostedTrial, checkoutSelection, getBillingUserForHost, hasProFeatureAccess, hasTeamFeatureAccess, requireResourceQuota, startHostedTrial } from '../services/subscription_access_service.js';
import { configureLifetime, createLifetimeCheckout, lifetimeAdmin, lifetimeAmounts, lifetimeCsv, lifetimeQuote, lifetimeStatus, releaseExpiredLifetime, setLifetimePartner, validateLifetimeSignup } from '../services/lifetime_service.js';

const defaults = { team_projects: 20, pro_ai_daily: 1000, team_ai_daily: 5000 };
const offer = { enabled: true, confirm_enable: true, team_projects: 32, pro_ai_daily: 7, team_ai_daily: 13 };
const partner = { code: 'founder', partner: '=partner', cap: 1, expires_at: '2099-01-01T00:00:00Z' };
const buyer = host_id => ({ host_id, _id: host_id, stripe_customer_id: host_id, is_active: true, is_verified: true, subscription_status: 'incomplete' });
const selection = { plan: 'pro', code: 'founder' };
const pilotIds = { usd: 'founding-v1', eur: 'founding-v1-eu' };

function hosted(t) {
	const previous = { ...config.stripe };
	const hosted = config.isHosted;
	t.after(() => { Object.assign(config.stripe, previous); config.isHosted = hosted; });
	config.isHosted = true;
	Object.assign(config.stripe, { currency: 'usd', secretKey: 'sk_test_local_fixture', webhookSecret: 'whsec_local_fixture' });
}

function stripeFixture(t) {
	const stripe = getStripe();
	const data = { subscriptions: [], schedules: [], refunds: [], disputes: [], sessions: [] };
	const list = key => async () => ({ data: data[key], has_more: false });
	t.mock.method(stripe.customers, 'retrieve', async id => ({ id }));
	t.mock.method(stripe.subscriptions, 'list', list('subscriptions'));
	t.mock.method(stripe.subscriptionSchedules, 'list', list('schedules'));
	t.mock.method(stripe.disputes, 'list', list('disputes'));
	t.mock.method(stripe.refunds, 'list', list('refunds'));
	t.mock.method(stripe.prices, 'list', async ({ lookup_keys: [lookup_key] }) => {
		const [, plan, , currency] = lookup_key.split('_');
		return { data: [{ active: true, lookup_key, currency, product: 'product', type: 'one_time', billing_scheme: 'per_unit', unit_amount: plan === 'pro' ? 19900 : 59900 }] };
	});
	t.mock.method(stripe.checkout.sessions, 'list', async ({ customer, status }) => ({ data: data.sessions.filter(item => item.customer === customer && (!status || status === item.status)), has_more: false }));
	t.mock.method(stripe.checkout.sessions, 'create', async (params, options) => {
		assert.equal(options.idempotencyKey, params.metadata.lifetime_order);
		assert.equal(params.mode, 'payment');
		assert.deepEqual(params.automatic_tax, { enabled: true });
		assert.deepEqual(params.adaptive_pricing, { enabled: false });
		assert.equal(params.line_items.length, 1);
		assert.equal(params.line_items[0].quantity, 1);
		assert.equal(params.line_items[0].price_data.tax_behavior, 'exclusive');
		assert.equal(params.line_items[0].price_data.recurring, undefined);
		assert.equal(params.allow_promotion_codes, undefined);
		assert.deepEqual(params.metadata, params.payment_intent_data.metadata);
		const price = { ...params.line_items[0].price_data, type: 'one_time' };
		const checkout = {
			...params, id: 'cs_' + data.sessions.length, status: 'open', url: 'https://checkout.invalid/', payment_status: 'unpaid',
			currency: price.currency, amount_subtotal: price.unit_amount, amount_total: price.unit_amount + 100,
			total_details: { amount_tax: 100, amount_discount: 0 }, automatic_tax: { status: 'complete' },
			line_items: { has_more: false, data: [{ quantity: 1, price }] },
		};
		data.sessions.push(checkout);
		return checkout;
	});
	t.mock.method(stripe.checkout.sessions, 'retrieve', async id => structuredClone(data.sessions.find(item => item.id === id)));
	t.mock.method(stripe.paymentIntents, 'retrieve', async () => structuredClone(data.intent));
	t.mock.method(stripe.charges, 'retrieve', async () => data.intent.latest_charge);
	data.pay = (checkout = data.sessions[0]) => {
		const { customer, metadata, currency, amount_total: amount } = checkout;
		const payment_intent = 'pi_' + checkout.id;
		Object.assign(checkout, { status: 'complete', payment_status: 'paid', payment_intent });
		const charge = { id: 'ch_' + checkout.id, status: 'succeeded', metadata, customer, currency, amount_captured: amount, paid: true, captured: true, payment_intent, amount_refunded: 0, created: 1780000000 };
		data.intent = { id: payment_intent, status: 'succeeded', customer, metadata, currency, amount, amount_received: amount, latest_charge: charge };
		return charge;
	};
	data.send = (type, object = data.sessions[0], valid = true) => {
		const payload = JSON.stringify({ id: 'evt_fixture', type, data: { object } });
		const header = stripe.webhooks.generateTestHeaderString({ payload, secret: valid ? config.stripe.webhookSecret : 'invalid' });
		return handleWebhook(Buffer.from(payload), header);
	};
	return data;
}

// Model a serialized, rollback-capable document write. The opt-in test below exercises the actual database.
async function fixture(t, currency = 'usd') {
	hosted(t);
	config.stripe.currency = currency;
	const data = stripeFixture(t);
	const db = { ledgers: {}, users: {}, tenants: {} };
	Object.defineProperty(db, 'ledger', { get: () => db.ledgers[pilotIds[config.stripe.currency]] });
	let queue = Promise.resolve();
	t.mock.method(mongoose.connection, 'transaction', callback => {
		const result = queue.then(async () => {
			const before = structuredClone(db);
			try { return await callback('fixture'); }
			catch (error) { Object.assign(db, before); throw error; }
		});
		queue = result.catch(() => {});
		return result;
	});
	const query = value => ({ select() { return this; }, lean: async () => structuredClone(value) });
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(LifetimePilot, 'findById', id => query(db.ledgers[id] ?? null));
	t.mock.method(LifetimePilot, 'findOneAndUpdate', ({ _id }, update, options) => {
		assert.equal(_id, pilotIds[config.stripe.currency]);
		assert.equal(options.session, 'fixture');
		assert.equal(update.$inc.__v, 1);
		if (options.upsert) db.ledgers[_id] ||= { codes: [], orders: [] };
		return query(db.ledgers[_id] ?? null);
	});
	t.mock.method(LifetimePilot, 'updateOne', async ({ _id }, update, options) => {
		assert.equal(_id, pilotIds[config.stripe.currency]);
		assert.equal(options.session, 'fixture');
		db.ledgers[_id] = structuredClone(update.$set);
	});
	function apply(row, update) {
		Object.assign(row, update.$set);
		for (const key in update.$unset) delete row[key];
		return { matchedCount: 1 };
	}
	t.mock.method(Tenant, 'findOneAndUpdate', (filter, update, options) => {
		assert.equal(options.session, 'fixture');
		const tenant = db.tenants[filter.host_id] ||= { _id: 'tenant-' + filter.host_id, owner: filter.host_id, plan: 'free', limit_projects: 6, project_limit_override: true };
		if (tenant.owner !== filter.owner || tenant.plan !== filter.plan || ('lifetime_order' in filter && (tenant.lifetime_order ?? null) !== filter.lifetime_order)) return query(null);
		apply(tenant, update);
		return query(tenant);
	});
	t.mock.method(Tenant, 'updateOne', async (filter, update) => apply(db.tenants[filter.host_id], update));
	t.mock.method(User, 'updateOne', async (filter, update, options) => {
		assert.equal(options.session, 'fixture');
		assert.equal(filter.stripe_checkout_attempt, null);
		const user = db.users[filter.host_id] ||= buyer(filter.host_id);
		if (user.stripe_checkout_attempt || user.stripe_subscription_id || (user.lifetime_order ?? null) !== filter.lifetime_order) return { matchedCount: 0 };
		return apply(user, update);
	});
	for (const model of [Project, TenantMember]) t.mock.method(model, 'countDocuments', () => ({ session: async () => 0 }));
	await configureLifetime(offer);
	await setLifetimePartner(partner);
	async function buy(id = 'one', input = selection) {
		const user = db.users[id] || buyer(id);
		const quote = user.lifetime_order ? undefined : (await lifetimeStatus(user, input.code)).quotes.find(item => item.plan === input.plan);
		return createLifetimeCheckout(user, { quote, ...input });
	}
	return { data, db, buy };
}

test('admin defaults are suggestions only and stale setup cannot replace stored terms', async t => {
	const { db, buy, data } = await fixture(t);
	await buy();
	delete db.ledger.offer;
	const before = structuredClone(db.ledger);
	const admin = await lifetimeAdmin();
	assert.deepEqual(admin.offer, { enabled: false });
	assert.deepEqual(admin.defaults, defaults);
	assert.deepEqual(db.ledger, before);
	const setup = { ...admin.defaults, expected_offer: admin.offer };
	assert.deepEqual(await configureLifetime(setup), { ...defaults, enabled: false });
	assert.deepEqual(db.ledger.codes, before.codes);
	assert.deepEqual(db.ledger.orders, before.orders);
	await assert.rejects(validateLifetimeSignup({ plan: 'team' }), { status: 409 });
	await assert.rejects(buy('two', { plan: 'team' }), { status: 409 });
	await assert.rejects(configureLifetime({ ...setup, enabled: true, confirm_enable: true }), { status: 409 });
	const saved = (await lifetimeAdmin()).offer;
	await configureLifetime({ ...defaults, enabled: true, confirm_enable: true });
	await assert.rejects(configureLifetime({ ...defaults, expected_offer: saved }), { status: 409 });
	await configureLifetime(offer);
	await assert.rejects(configureLifetime({ ...defaults, expected_offer: saved }), { status: 409 });
	assert.equal((await lifetimeAdmin()).offer.team_projects, 32);
	data.pay();
	await data.send('checkout.session.completed');
	await configureLifetime(defaults);
	assert.equal(db.tenants.one.limit_ai_workflows_per_day, 7);
	assert.deepEqual((await lifetimeStatus(db.users.one)).order.limits, before.orders[0].limits);
	db.ledger.offer = { enabled: true, team_projects: 37 };
	assert.deepEqual((await lifetimeAdmin()).offer, db.ledger.offer);
	assert.equal((await lifetimeStatus(buyer('two'))).enabled, false);
	assert.equal((await configureLifetime({ ...defaults, team_projects: 37 })).enabled, false);
});

for (const currency of ['usd', 'eur']) for (const plan of ['pro', 'team']) test(`founding ${plan} ${currency} checkout, tax verification and refund`, async t => {
	const { db, buy, data } = await fixture(t, currency);
	await configureLifetime(defaults);
	await validateLifetimeSignup({ plan });
	const list = plan === 'pro' ? 19900 : 59900;
	const limits = plan === 'pro' ? { limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 1000 } : { limit_projects: 20, limit_users: 10, limit_ai_workflows_per_day: 5000 };
	const prices = getStripe().prices.list;
	const lookup_key = `streamient_${plan}_lifetime_${currency}`;
	for (const invalid of [null, { type: 'recurring' }, { unit_amount: list + 1 }, { currency: currency === 'usd' ? 'eur' : 'usd' }]) {
		prices.mock.mockImplementationOnce(async () => ({ data: invalid ? [{ active: true, lookup_key, currency, product: 'product', type: 'one_time', billing_scheme: 'per_unit', unit_amount: list, ...invalid }] : [] }));
		await assert.rejects(buy('one', { plan }), /price unavailable/);
	}
	assert.equal(db.ledger.orders.length, 0);
	await buy('one', { plan });
	assert.deepEqual(prices.mock.calls.at(-1).arguments[0], { active: true, lookup_keys: [lookup_key], limit: 1 });
	const [checkout] = data.sessions;
	assert.equal(checkout.currency, currency);
	assert.equal(checkout.amount_subtotal, list);
	assert.deepEqual(db.ledger.orders[0].limits, limits);
	await configureLifetime(offer);
	const charge = data.pay();
	checkout.automatic_tax.status = 'failed';
	await assert.rejects(data.send('checkout.session.completed'), /verification/);
	checkout.automatic_tax.status = 'complete';
	checkout.total_details.amount_tax++;
	await assert.rejects(data.send('checkout.session.completed'), /verification/);
	assert.equal(db.tenants.one.plan, 'free');
	checkout.total_details.amount_tax--;
	await data.send('checkout.session.async_payment_succeeded');
	assert.equal(db.tenants.one.plan, plan);
	for (const [field, limit] of Object.entries(limits)) assert.equal(db.tenants.one[field], limit);
	assert.equal(db.ledger.orders[0].tax, 100);
	charge.amount_refunded = list + 100;
	const refund = { id: 're_one', object: 'refund', charge: charge.id, amount: charge.amount_refunded, currency, status: 'succeeded' };
	data.refunds.push(refund);
	await data.send('refund.created', refund);
	assert.equal(db.tenants.one.plan, 'free');
	assert.equal(db.ledger.orders[0].state, 'refunded');
	assert.equal((await lifetimeAdmin()).sold, 1);
});

test('limit edits serialize with stops and only confirmed enable requests reopen sales', async t => {
	const { db } = await fixture(t);
	const limits = { team_projects: 10, pro_ai_daily: 8, team_ai_daily: 12 };
	const expected_offer = await configureLifetime(limits);
	assert.equal(expected_offer.enabled, true);
	await Promise.all([configureLifetime({ enabled: false }), configureLifetime({ ...limits, team_projects: 12, expected_offer })]);
	assert.deepEqual(db.ledger.offer, { ...limits, team_projects: 12, enabled: false });
	await assert.rejects(configureLifetime({ ...limits, enabled: true }), { status: 400 });
	assert.equal(db.ledger.offer.enabled, false);
	assert.equal((await configureLifetime(offer)).enabled, true);
});

test('new checkout requires the exact public quote under the reservation lock, resume uses its snapshot', async t => {
	const { data, db, buy } = await fixture(t);
	const user = buyer('one');
	const input = { plan: 'team', code: partner.code };
	const [, quote] = (await lifetimeStatus(user, input.code)).quotes;
	const changed = { status: 409, code: 'lifetime_quote_changed' };
	await assert.rejects(createLifetimeCheckout(user, input), changed);
	for (const edit of [{ currency: 'eur' }, { list: 1 }, { subtotal: 1 }, { code: '' }, { discount_bps: 1 }, { limits: { ...quote.limits, limit_users: 11 } }]) {
		await assert.rejects(createLifetimeCheckout(user, { ...input, quote: { ...quote, ...edit } }), changed);
	}
	getStripe().subscriptionSchedules.list.mock.mockImplementationOnce(async () => {
		await configureLifetime({ ...offer, team_projects: 10 });
		return { data: [], has_more: false };
	});
	await assert.rejects(createLifetimeCheckout(user, { ...input, quote }), changed);
	const [, reduced] = (await lifetimeStatus(user, input.code)).quotes;
	assert.equal(reduced.limits.limit_projects, 10);
	await setLifetimePartner({ ...partner, discount_bps: 500 });
	await assert.rejects(createLifetimeCheckout(user, { ...input, quote: reduced }), changed);
	assert.equal(db.ledger.orders.length, 0);
	assert.equal(data.sessions.length, 0);
	await buy('one', input);
	await configureLifetime(offer);
	await createLifetimeCheckout(db.users.one, input);
	assert.equal(data.sessions.length, 1);
	assert.equal(db.ledger.orders[0].limits.limit_projects, 10);
	assert.equal(db.ledger.orders[0].discount_bps, 500);
});

test('a stale Team quote from another tab cannot open the pending checkout', async t => {
	const { db, data } = await fixture(t);
	const user = buyer('one');
	const input = { plan: 'team', code: partner.code };
	const [, tabA] = (await lifetimeStatus(user, input.code)).quotes;
	await configureLifetime({ ...offer, team_projects: 10 });
	const [, tabB] = (await lifetimeStatus(user, input.code)).quotes;
	assert.equal(tabA.limits.limit_projects, 32);
	assert.equal(tabB.limits.limit_projects, 10);
	const url = await createLifetimeCheckout(user, { ...input, quote: tabB });
	const { customers, subscriptions, subscriptionSchedules, prices, checkout: { sessions } } = getStripe();
	const calls = () => [customers.retrieve, subscriptions.list, subscriptionSchedules.list, prices.list, sessions.list, sessions.create, sessions.retrieve].map(method => method.mock.callCount());
	const before = calls();
	const changed = { status: 409, code: 'lifetime_quote_changed' };
	await assert.rejects(createLifetimeCheckout(db.users.one, { ...input, quote: tabA }), changed);
	await configureLifetime(offer);
	for (const quote of [tabA, null, { ...tabB, subtotal: 1 }, { ...tabB, discount_bps: 0 }]) {
		await assert.rejects(createLifetimeCheckout(db.users.one, { ...input, quote }), changed);
	}
	assert.deepEqual(calls(), before);
	assert.equal(await createLifetimeCheckout(db.users.one, { ...input, quote: tabB }), url);
	assert.equal(await createLifetimeCheckout(db.users.one, input), url);
	assert.equal(data.sessions.length, 1);
});

test('hosted opt-in, finite limits, server amounts, nonstacking and integer rounding', async t => {
	hosted(t);
	const ledger = { offer, orders: [], codes: [] };
	assert.throws(() => lifetimeQuote({}, 'pro'));
	assert.throws(() => lifetimeQuote(ledger, 'free'));
	assert.throws(() => lifetimeQuote(ledger, 'pro', '', 'gbp'));
	assert.equal(checkoutSelection({ plan: 'team', interval: 'lifetime' }), undefined);
	await assert.rejects(configureLifetime({ ...offer, team_projects: 0 }));
	await assert.rejects(configureLifetime({ ...offer, pro_ai_daily: 1.1 }));
	await assert.rejects(setLifetimePartner({ ...partner, expires_at: '2020-01-01' }));
	await assert.rejects(setLifetimePartner({ ...partner, discount_bps: 10000 }));
	await assert.rejects(setLifetimePartner({ ...partner, code: ['a', 'b'] }));
	const team = lifetimeQuote(ledger, 'team', '', 'eur');
	assert.equal(team.subtotal, 59900);
	assert.deepEqual(team.limits, { limit_projects: 32, limit_users: 10, limit_ai_workflows_per_day: 13 });
	assert.equal(lifetimeQuote(ledger, 'pro').subtotal, 19900);
	assert.equal(lifetimeAmounts({ subtotal: 199, commission_bps: 5000 }, 200, 0, []).commission, 100);
	config.isHosted = false;
	await assert.rejects(createLifetimeCheckout(buyer('one'), selection));
	assert.throws(() => lifetimeQuote(ledger, 'pro'));
});

for (const [currency, lastSpot] of [['usd', false], ['usd', true], ['eur', true]]) test(`simultaneous ${currency} buyers cannot oversell the last ${lastSpot ? 'regional spot' : 'partner use'}`, async t => {
	const { buy, db, data } = await fixture(t, currency);
	if (lastSpot) db.ledger.orders = Array.from({ length: 99 }, () => ({ paid_at: 'past' }));
	const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => buy('buyer' + i, { plan: i % 2 ? 'pro' : 'team', code: lastSpot ? '' : 'founder' })));
	assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
	assert.equal(data.sessions.length, 1);
	assert.equal(db.ledger.orders.length, lastSpot ? 100 : 1);
	const checkout = data.sessions[0];
	await assert.rejects(data.send('checkout.session.expired'), /verification/);
	assert.equal(db.ledger.orders.length, lastSpot ? 100 : 1);
	checkout.status = 'expired';
	await data.send('checkout.session.expired');
	await data.send('checkout.session.expired');
	assert.equal(db.ledger.orders.length, lastSpot ? 99 : 0);
	assert.equal(db.users[checkout.customer].lifetime_order, undefined);
	await buy('new');
	assert.equal(data.sessions.length, 2);
});

test('US sellout leaves EU launch and sales independent', async t => {
	const { buy, db, data } = await fixture(t);
	db.ledger.orders = Array.from({ length: 100 }, () => ({ paid_at: 'past' }));
	const us = structuredClone(db.ledger);
	await assert.rejects(validateLifetimeSignup({ plan: 'team' }), /spots/);
	config.stripe.currency = 'eur';
	assert.deepEqual((await lifetimeAdmin()).offer, { enabled: false });
	assert.equal((await lifetimeAdmin()).sold, 0);
	assert.deepEqual((await lifetimeAdmin()).codes, []);
	assert.equal((await lifetimeStatus(buyer('one'))).enabled, false);
	await configureLifetime(offer);
	await buy('one', { plan: 'team' });
	assert.equal(data.sessions[0].currency, 'eur');
	assert.equal((await lifetimeAdmin()).reserved, 1);
	assert.equal((await lifetimeAdmin()).sold, 0);
	data.pay();
	await data.send('checkout.session.completed');
	assert.equal((await lifetimeAdmin()).sold, 1);
	config.stripe.currency = 'usd';
	assert.deepEqual(db.ledger, us);
	assert.equal((await lifetimeAdmin()).sold, 100);
	assert.equal((await lifetimeAdmin()).reserved, 0);
	assert.equal((await lifetimeStatus(buyer('one'))).order, null);
});

test('stopped sales only resume an open session with the original owner and terms', async t => {
	const { buy, data, db } = await fixture(t);
	const [quote] = (await lifetimeStatus(buyer('one'), selection.code)).quotes;
	const url = await buy();
	await configureLifetime({ enabled: false });
	const user = db.users.one;
	const [checkout] = data.sessions;
	const sessions = getStripe().checkout.sessions;
	assert.equal((await lifetimeStatus(user)).order.can_resume, true);
	checkout.status = 'expired';
	assert.equal((await lifetimeStatus(user)).order.can_resume, false);
	await assert.rejects(buy(), { status: 409 });
	checkout.status = 'open';
	await assert.rejects(buy('two'), { status: 409 });
	await assert.rejects(createLifetimeCheckout({ ...user, _id: 'other' }, selection), { status: 409 });
	await assert.rejects(createLifetimeCheckout(user, { ...selection, plan: 'team' }), { status: 409 });
	await assert.rejects(createLifetimeCheckout(user, { ...selection, code: 'other' }), { status: 409 });
	await assert.rejects(createLifetimeCheckout(user, { ...selection, quote: { ...quote, subtotal: 1 } }), { code: 'lifetime_quote_changed' });
	sessions.retrieve.mock.mockImplementationOnce(async () => undefined);
	await assert.rejects(buy());
	for (const [object, key, invalid] of [
		[checkout, 'payment_status', 'paid'],
		[checkout, 'currency', 'eur'],
		[checkout, 'amount_subtotal', 1],
		[checkout, 'expires_at', checkout.expires_at + 60],
		[checkout.metadata, 'streamient_user_id', 'other'],
		[checkout.line_items.data[0], 'quantity', 2],
	]) {
		const original = object[key];
		object[key] = invalid;
		await assert.rejects(buy());
		object[key] = original;
	}
	assert.equal(await createLifetimeCheckout(user, { ...selection, quote }), url);
	assert.equal(await buy(), url);
	assert.equal(sessions.create.mock.callCount(), 1);
	assert.equal((await lifetimeAdmin()).reserved, 1);
});

for (const enabled of [true, false]) {
	for (const seconds of [1799, 1800, 1801]) {
		test(`failed checkout with ${seconds}s left and sales ${enabled ? 'open' : 'stopped'}`, async t => {
			const { buy, data, db } = await fixture(t);
			const { create } = getStripe().checkout.sessions;
			let now = Date.now();
			t.mock.method(Date, 'now', () => now);
			create.mock.mockImplementationOnce(async () => { throw new Error('create failed'); });
			await assert.rejects(buy(), /create failed/);
			const [order] = db.ledger.orders;
			now = (order.expires_at - seconds) * 1000;
			if (!enabled) await configureLifetime({ enabled: false });
			const status = await lifetimeStatus(db.users.one);
			const eligible = enabled && seconds === 1801;
			assert.equal(status.order.can_retry, eligible);
			assert.equal(status.order.can_resume, false);
			assert.deepEqual(status.quotes, []);
			assert.equal(create.mock.callCount(), 1);
			if (eligible) {
				assert.equal(await buy(), data.sessions[0].url);
				assert.equal(create.mock.calls[1].arguments[1].idempotencyKey, order.id);
				assert.equal(data.sessions[0].expires_at, order.expires_at);
				assert.equal(data.sessions[0].amount_subtotal, order.subtotal);
				assert.equal((await lifetimeStatus(db.users.one)).order.can_retry, false);
			} else await assert.rejects(buy(), { status: 409 });
			assert.equal(data.sessions.length, eligible ? 1 : 0);
			assert.equal(db.ledger.orders.length, 1);
		});
	}
}

test('stopped sales cannot create a session for an unbound reservation', async t => {
	const { buy, data, db } = await fixture(t);
	const { checkout: { sessions }, customers } = getStripe();
	const { create } = sessions;
	create.mock.mockImplementationOnce(async () => { throw new Error('create failed'); });
	await assert.rejects(buy(), /create failed/);
	assert.equal((await lifetimeStatus(db.users.one)).order.can_resume, false);
	await configureLifetime({ enabled: false });
	assert.equal((await lifetimeStatus(db.users.one)).order.can_resume, false);
	assert.equal(db.ledger.orders[0].session_id, undefined);
	await assert.rejects(buy(), { status: 409 });
	await configureLifetime(offer);
	customers.retrieve.mock.mockImplementationOnce(async id => {
		await configureLifetime({ enabled: false });
		return { id };
	});
	await assert.rejects(buy(), { status: 409 });
	assert.equal(create.mock.callCount(), 1);
	assert.equal(data.sessions.length, 0);
	assert.equal((await lifetimeAdmin()).reserved, 1);
});

test('signed paid facts bind the original workspace and price, snapshots survive code edits and closing sales', async t => {
	const { buy, db, data } = await fixture(t);
	await buy('one', { ...selection, currency: 'eur', subtotal: 1, discount_bps: 9999 });
	const session = data.sessions[0];
	assert.equal(session.amount_subtotal, 17910);
	assert.equal(session.currency, 'usd');
	assert.equal((await lifetimeStatus(db.users.one)).order.state, 'pending');
	await buy();
	assert.equal(data.sessions.length, 1);
	await assert.rejects(createCheckoutSession(db.users.one, { plan: 'team' }), { code: 'billing_conflict' });
	assert.equal(canStartHostedTrial(db.users.one), false);
	assert.equal(await startHostedTrial({ host_id: 'one', owner: 'one', selection: { plan: 'team' }, isHosted: true }), 'unavailable');
	await setLifetimePartner({ ...partner, commission_bps: 10, discount_bps: 50, enabled: false });
	await configureLifetime({ enabled: false });
	await assert.rejects(buy('two'));
	const charge = data.pay();
	await fulfillCheckoutSession(db.users.one, session, getStripe());
	await assert.rejects(data.send('checkout.session.completed', session, false), { type: 'StripeSignatureVerificationError' });
	for (const [object, key, invalid] of [[session.metadata, 'host_id', 'other'], [session, 'customer', 'other'], [session, 'currency', 'eur'], [session.line_items.data[0], 'quantity', 2], [session, 'amount_subtotal', 1], [charge, 'amount_captured', 1]]) {
		const original = object[key];
		object[key] = invalid;
		await assert.rejects(data.send('checkout.session.completed'), /verification/);
		object[key] = original;
	}
	assert.equal(db.tenants.one.plan, 'free');
	await Promise.all([data.send('checkout.session.completed'), data.send('checkout.session.completed')]);
	await data.send('checkout.session.completed');
	assert.equal(Tenant.updateOne.mock.callCount(), 1);
	assert.equal(db.tenants.one.limit_projects, 10);
	assert.equal(db.tenants.one.limit_users, 3);
	assert.equal(db.tenants.one.limit_ai_workflows_per_day, 7);
	assert.ok(hasProFeatureAccess(null, db.tenants.one.plan, true));
	assert.equal(hasTeamFeatureAccess(null, db.tenants.one.plan, true), false);
	assert.equal(db.ledger.orders[0].commission, 3582);
	assert.equal((await lifetimeAdmin()).sold, 1);
	assert.match(await lifetimeCsv(), /"FOUNDER","'=partner","1000","17910","100","18010"/);
});

test('lost responses reuse the session and an elapsed deadline alone cannot free a spot', async t => {
	const { buy, data, db } = await fixture(t);
	const sessions = getStripe().checkout.sessions;
	const create = sessions.create;
	sessions.create = async (...args) => { await create(...args); throw new Error('lost response'); };
	t.after(() => { sessions.create = create; });
	await assert.rejects(buy(), /lost response/);
	const [session] = data.sessions;
	for (session.status of ['expired', 'complete', 'open']) {
		const { order } = await lifetimeStatus(db.users.one);
		assert.equal(order.can_retry, false);
		assert.equal(order.can_resume, session.status === 'open');
		if (session.status !== 'open') await assert.rejects(buy(), { status: 409 });
	}
	await configureLifetime({ enabled: false });
	assert.equal((await lifetimeStatus(db.users.one)).order.can_resume, true);
	assert.equal(db.ledger.orders[0].session_id, undefined);
	assert.equal(await buy(), data.sessions[0].url);
	assert.equal(create.mock.callCount(), 1);
	assert.equal(data.sessions.length, 1);
	const order = db.ledger.orders[0];
	assert.equal(order.session_id, data.sessions[0].id);
	await assert.rejects(releaseExpiredLifetime(order.id));
	order.expires_at = 1;
	assert.equal((await lifetimeStatus(db.users.one)).order.can_resume, false);
	await assert.rejects(releaseExpiredLifetime(order.id), /not expired/);
	assert.equal(db.ledger.orders.length, 1);
	data.sessions[0].status = 'expired';
	await releaseExpiredLifetime(order.id);
	assert.equal(db.ledger.orders.length, 0);
});

test('pending and failed async payments stay locked until verified failure', async t => {
	const { buy, data, db } = await fixture(t);
	await buy();
	const session = data.sessions[0];
	data.pay();
	session.payment_status = 'unpaid';
	data.intent.status = 'processing';
	data.intent.amount_received = 0;
	data.intent.latest_charge = null;
	await data.send('checkout.session.completed');
	await configureLifetime({ enabled: false });
	assert.equal((await lifetimeStatus(db.users.one)).order.can_resume, false);
	await assert.rejects(buy(), { status: 409 });
	await configureLifetime(offer);
	await assert.rejects(data.send('checkout.session.async_payment_failed'), /verification/);
	await assert.rejects(data.send('checkout.session.async_payment_succeeded'), /verification/);
	assert.equal(db.ledger.orders.length, 1);
	assert.equal(db.tenants.one.plan, 'free');
	data.intent.status = 'requires_payment_method';
	await data.send('checkout.session.async_payment_failed');
	assert.equal(db.ledger.orders.length, 0);
	await buy();
	data.pay(data.sessions[1]);
	await data.send('checkout.session.async_payment_succeeded', data.sessions[1]);
	assert.equal(db.tenants.one.plan, 'pro');
});

test('Team grants finite stored ceilings and blocks an admin limit reset without removing prior trial history', async t => {
	const { buy, data, db } = await fixture(t, 'eur');
	db.users.one = { ...buyer('one'), subscription_status: 'trialing', trial_source: 'no_card', hosted_trial: { plan: 'pro' } };
	await buy('one', { plan: 'team' });
	assert.equal(data.sessions[0].currency, 'eur');
	assert.equal(data.sessions[0].amount_subtotal, 59900);
	data.pay();
	await data.send('checkout.session.completed');
	const tenant = db.tenants.one;
	assert.equal(tenant.limit_users, 10);
	assert.equal(tenant.limit_projects, 32);
	assert.equal(tenant.limit_ai_workflows_per_day, 13);
	assert.ok(hasTeamFeatureAccess(db.users.one, tenant.plan, true));
	assert.deepEqual(db.users.one.hosted_trial, { plan: 'pro' });
	t.mock.method(Tenant, 'findById', () => ({ select() { return this; }, lean: async () => tenant }));
	await assert.rejects(updateAdminAccount(new mongoose.Types.ObjectId(), { limit_projects: 0 }), { code: 'lifetime_locked' });
});

test('a concurrent refund defeats a delayed paid snapshot and the signed retry converges', async t => {
	const { buy, data, db } = await fixture(t);
	await buy();
	const charge = data.pay();
	const refunds = getStripe().refunds;
	const pause = Promise.withResolvers();
	const reading = Promise.withResolvers();
	refunds.list.mock.mockImplementationOnce(async () => {
		reading.resolve();
		await pause.promise;
		return { data: [], has_more: false };
	});
	const payment = data.send('checkout.session.completed');
	await reading.promise;
	charge.amount_refunded = charge.amount_captured;
	const refund = { object: 'refund', id: 're_one', status: 'succeeded', amount: charge.amount_captured, currency: 'usd', charge: charge.id };
	data.refunds.push(refund);
	await data.send('refund.updated', refund);
	pause.resolve();
	await assert.rejects(payment, /verification/);
	await data.send('checkout.session.completed');
	assert.equal(db.tenants.one.plan, 'free');
	assert.equal(db.ledger.orders[0].state, 'refunded');
	assert.equal(db.ledger.orders[0].commission, 0);
});

test('partial and full refunds, disputes, reinstatement and stale completions use current retained sales', async t => {
	const { buy, data, db } = await fixture(t);
	await buy();
	const charge = data.pay();
	const refund = { id: 're_one', object: 'refund', charge: charge.id, currency: 'usd', amount: 9005, status: 'succeeded' };
	data.refunds.push(refund);
	charge.amount_refunded = refund.amount;
	await data.send('refund.updated', refund);
	assert.equal(db.ledger.orders[0].commission, 1791);
	assert.match(await lifetimeCsv(), /"9005","0","re_one"/);
	assert.equal(db.tenants.one.plan, 'pro');
	const dispute = { object: 'dispute', charge: charge.id, amount: 9005, currency: 'usd', status: 'under_review' };
	data.disputes.push(dispute);
	await data.send('charge.dispute.created', dispute);
	await data.send('checkout.session.completed');
	assert.equal(db.tenants.one.plan, 'free');
	assert.equal(db.tenants.one.limit_projects, 6);
	assert.equal(db.ledger.orders[0].commission, 0);
	dispute.status = 'won';
	await data.send('charge.dispute.funds_reinstated', dispute);
	assert.equal(db.tenants.one.plan, 'pro');
	assert.equal(db.ledger.orders[0].commission, 1791);
	refund.amount = charge.amount_refunded = 18010;
	await data.send('charge.refunded', { object: 'charge', id: charge.id });
	assert.equal(db.tenants.one.plan, 'free');
	assert.equal(db.tenants.one.limit_projects, 6);
	assert.equal(db.ledger.orders[0].commission, 0);
	assert.equal((await lifetimeAdmin()).codes[0].used, 1);
	db.tenants.one.plan = 'team';
	db.users.one.stripe_subscription_id = 'sub_new';
	await data.send('checkout.session.completed');
	assert.equal(db.tenants.one.plan, 'team');
	assert.equal(db.ledger.orders.length, 1);
});

test('a lost dispute cannot reinstate over a replacement plan', async t => {
	const { buy, data, db } = await fixture(t);
	await buy();
	const charge = data.pay();
	await data.send('checkout.session.completed');
	const dispute = { charge: charge.id, currency: 'usd', amount: 18010, status: 'lost' };
	data.disputes.push(dispute);
	await data.send('charge.dispute.closed', dispute);
	assert.equal(db.users.one.lifetime_order, undefined);
	db.tenants.one.plan = 'team';
	dispute.status = 'won';
	await data.send('charge.dispute.funds_reinstated', dispute);
	assert.equal(db.tenants.one.plan, 'team');
	assert.equal(db.ledger.orders[0].review, true);
});

test('blocks concurrent and external subscription commitments before accepting one-time checkout', async t => {
	const { buy, db, data } = await fixture(t);
	data.subscriptions.push({ status: 'incomplete' });
	await assert.rejects(buy(), /subscription/);
	data.subscriptions = [];
	data.schedules.push({ status: 'not_started' });
	await assert.rejects(buy(), /Scheduled/);
	data.schedules = [];
	data.sessions.push({ mode: 'subscription', customer: 'one', status: 'open' });
	await assert.rejects(buy(), /pending/);
	data.sessions[0].status = 'complete';
	data.sessions[0].payment_status = 'unpaid';
	await assert.rejects(buy(), /pending/);
	data.sessions = [];
	db.users.one = { ...buyer('one'), stripe_checkout_attempt: { key: 'reserved' } };
	await assert.rejects(buy(), /pending/);
	assert.equal(db.ledger.orders.length, 0);
	assert.equal(data.sessions.length, 0);
});

test('admin settings and CSV require the hosted admin session and owner routes reject unverified buyers', async t => {
	await fixture(t);
	const app = express();
	let admin = false;
	let isHosted = true;
	app.use(express.json(), (req, res, next) => {
		req.isHosted = isHosted;
		req.session = { isAdmin: admin };
		next();
	});
	app.use('/admin', adminRoutes);
	const server = app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.once('listening', resolve));
	t.after(() => server.close());
	const request = (path, body) => fetch('http://127.0.0.1:' + server.address().port + '/admin/api/lifetime' + path, {
		method: body ? 'PUT' : 'GET', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body),
	});
	assert.equal((await request('/sales.csv')).status, 403);
	assert.equal((await request('/offer', offer)).status, 403);
	admin = true;
	isHosted = false;
	assert.equal((await request('')).status, 404);
	isHosted = true;
	assert.equal((await request('/offer', { enabled: true })).status, 400);
	assert.equal((await (await request('')).json()).cap, 100);
	assert.equal((await request('/sales.csv')).status, 200);
	const checkout = billingRoutes.stack.find(layer => layer.route?.path === '/billing/lifetime/checkout').route.stack[0].handle;
	assert.equal(await checkout({ isHosted, billingUser: { ...buyer('one'), is_verified: false } }, { sendStatus: value => value }), 404);
});

const mongo = { skip: process.env.STREAMIENT_BILLING_INTEGRATION !== '1' };
async function mongoFixture(t, setup = true) {
	hosted(t);
	const uri = new URL(process.env.MONGO_URI);
	assert.equal(uri.hostname, '127.0.0.1');
	const dbName = 'streamient_lifetime_test_' + randomUUID().replaceAll('-', '');
	await mongoose.connect(uri.href, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.name, dbName);
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([LifetimePilot.init(), User.init(), Tenant.init(), Project.init(), TenantMember.init()]);
	const data = stripeFixture(t);
	if (!setup) return data;
	await configureLifetime(offer);
	await setLifetimePartner(partner);
	return data;
}

test('regional pilots save closed, allocate independent caps and enforce purchased limits', mongo, async t => {
	const data = await mongoFixture(t, false);
	assert.equal(await LifetimePilot.countDocuments(), 0);
	for (const [plan, currency, projects, members] of [['pro', 'usd', 10, 3], ['team', 'eur', 20, 10]]) {
		config.stripe.currency = currency;
		const admin = await lifetimeAdmin();
		assert.deepEqual(admin.offer, { enabled: false });
		assert.deepEqual(admin.defaults, defaults);
		assert.equal(admin.sold, 0);
		assert.equal(admin.reserved, 0);
		const saved = await configureLifetime({ ...admin.defaults, expected_offer: admin.offer });
		assert.deepEqual(saved, { ...defaults, enabled: false });
		assert.equal((await lifetimeStatus(buyer('one'))).enabled, false);
		await configureLifetime({ ...defaults, expected_offer: saved, enabled: true, confirm_enable: true });
		const seeded = await LifetimePilot.updateOne({ _id: pilotIds[currency] }, { $set: { orders: Array.from({ length: 99 }, () => ({ paid_at: 'past' })) } });
		assert.equal(seeded.matchedCount, 1);
		const host_id = plan;
		const owner = new mongoose.Types.ObjectId();
		const tenant = await Tenant.create({ host_id, owner, name: plan });
		const user = await User.create({ ...buyer(host_id), _id: owner, name: plan, password: 'fixture', email: plan + '@example.invalid' });
		const quote = (await lifetimeStatus(user)).quotes.find(item => item.plan === plan);
		await createLifetimeCheckout(user, { plan, quote });
		const checkout = data.sessions.at(-1);
		assert.equal(checkout.currency, currency);
		data.pay(checkout);
		await data.send('checkout.session.completed', checkout);
		const quota = resource => mongoose.connection.transaction(session => requireResourceQuota(host_id, resource, session));
		const member = () => ({ host_id, tenant: tenant._id, user: new mongoose.Types.ObjectId() });
		await Project.create(Array.from({ length: projects - 1 }, (_, i) => ({ host_id, owner, name: 'Project ' + i })));
		await TenantMember.create(Array.from({ length: members - 2 }, member));
		for (const resource of ['projects', 'users']) await quota(resource);
		await Project.create({ host_id, owner, name: 'Last' });
		await TenantMember.create(member());
		for (const limit of ['projects', 'users']) await assert.rejects(quota(limit), { code: 'ACCOUNT_LIMIT', limit });
		assert.equal((await lifetimeAdmin()).sold, 100);
		for (const plan of ['pro', 'team']) await assert.rejects(validateLifetimeSignup({ plan }), /spots/);
		assert.equal((await lifetimeStatus(buyer('more'))).enabled, false);
	}
	assert.equal(await LifetimePilot.countDocuments(), 2);
});

test('pending Pro caps Team trial creation until verified release and pending Team cannot lift Free limits', mongo, async t => {
	const data = await mongoFixture(t);
	const host_id = 'trial';
	const owner = new mongoose.Types.ObjectId();
	const tenant = await Tenant.create({ host_id, owner, name: host_id, user_limit_override: false });
	const user = await User.create({ ...buyer(host_id), _id: owner, name: host_id, password: 'fixture', email: 'trial@example.invalid' });
	assert.equal(await startHostedTrial({ host_id, owner, selection: { plan: 'team' }, isHosted: true }), 'started');
	await TenantMember.create([owner, new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()].map(user => ({ host_id, user, tenant: tenant._id })));
	await Project.create(Array.from({ length: 10 }, (_, i) => ({ host_id, owner, name: 'Project ' + i })));
	const quota = resource => mongoose.connection.transaction(session => requireResourceQuota(host_id, resource, session));
	const { quotes } = await lifetimeStatus(user);
	await createLifetimeCheckout(user, { plan: 'pro', quote: quotes[0] });
	for (const limit of ['users', 'projects']) await assert.rejects(quota(limit), { code: 'ACCOUNT_LIMIT', limit });
	assert.equal((await Tenant.findById(tenant._id).lean()).plan, 'free');
	data.sessions[0].status = 'expired';
	await data.send('checkout.session.expired');
	for (const limit of ['users', 'projects']) await quota(limit);
	assert.equal((await User.findById(owner).lean()).hosted_trial.plan, 'team');
	await User.updateOne({ _id: owner }, { $set: { trial_ends_at: new Date(0) } });
	await createLifetimeCheckout(user, { plan: 'team', quote: quotes[1] });
	for (const limit of ['users', 'projects']) await assert.rejects(quota(limit), { code: 'ACCOUNT_LIMIT', limit });
	assert.equal(await Project.countDocuments({ host_id }), 10);
	assert.equal(await TenantMember.countDocuments({ host_id }), 3);
});

test('lost recurring create response clears only on verified expiry, with or without the webhook', mongo, async t => {
	const data = await mongoFixture(t);
	const host_id = 'lost';
	const owner = new mongoose.Types.ObjectId();
	await Tenant.create({ host_id, owner, name: host_id });
	const user = await User.create({ ...buyer(host_id), _id: owner, name: host_id, password: 'fixture', email: 'lost@example.invalid' });
	const params = { ...buildCheckoutSessionParams(user, host_id, 'price_one'), expires_at: Math.floor(Date.now() / 1000) - 1 };
	const attempt = { key: 'lost-response', params };
	await User.updateOne({ _id: owner }, { $set: { stripe_checkout_attempt: attempt } });
	const expired = { ...params, id: 'cs_expired', status: 'expired', payment_status: 'unpaid', line_items: { has_more: false, data: [{ price: { id: 'price_one' }, quantity: 1 }] } };
	const current = () => getBillingUserForHost(host_id);
	const [quote] = (await lifetimeStatus(user)).quotes;
	const checkout = async () => createLifetimeCheckout(await current(), { plan: 'pro', quote });
	await assert.rejects(checkout(), /pending/);
	data.sessions.push(expired);
	await data.send('checkout.session.expired', { ...expired, id: 'cs_other' });
	assert.equal((await current()).stripe_checkout_attempt.key, attempt.key);
	await data.send('checkout.session.expired');
	assert.equal((await current()).stripe_checkout_attempt, undefined);
	await User.updateOne({ _id: owner }, { $set: { stripe_checkout_attempt: { ...attempt, key: 'replacement' } } });
	data.sessions.push({ ...expired, id: 'cs_second' });
	await assert.rejects(checkout(), /pending/);
	data.sessions.shift();
	await checkout();
	assert.equal((await current()).stripe_checkout_attempt, undefined);
	assert.equal(data.sessions.filter(item => item.status === 'open').length, 1);
});

test('Mongo transactions enforce the last regional place across simultaneous Pro and Team buyers', mongo, async t => {
	const data = await mongoFixture(t, false);
	for (const [index, currency] of ['usd', 'eur'].entries()) {
		config.stripe.currency = currency;
		await configureLifetime(offer);
		await LifetimePilot.updateOne({ _id: pilotIds[currency] }, { $set: { orders: Array.from({ length: 99 }, () => ({ paid_at: 'past' })) } });
		const users = await Promise.all(['pro', 'team'].map(async plan => {
			const host_id = plan + currency;
			const user = await User.create({ ...buyer(host_id), _id: new mongoose.Types.ObjectId(), name: host_id, password: 'fixture', email: host_id + '@example.invalid' });
			await Tenant.create({ host_id, owner: user._id, name: host_id });
			return user;
		}));
		const { quotes } = await lifetimeStatus(users[0]);
		const attempts = await Promise.allSettled(users.map((user, i) => createLifetimeCheckout(user, { plan: quotes[i].plan, quote: quotes[i] })));
		assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
		assert.equal(attempts.find(item => item.status === 'rejected').reason.code, 'lifetime_unavailable');
		assert.equal(data.sessions.length, index + 1);
		const checkout = data.sessions.at(-1);
		assert.equal(checkout.currency, currency);
		data.pay(checkout);
		await data.send('checkout.session.completed', checkout);
		assert.equal(await Tenant.countDocuments({ host_id: checkout.customer, plan: checkout.metadata.plan }), 1);
		assert.equal((await lifetimeAdmin()).sold, 100);
	}
});

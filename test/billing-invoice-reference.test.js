import { items, price, catalogPrice } from './helpers/billing-prices.js';
import { afterEach, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import config from '../config.js';
import { getStripe } from '../modules/stripe.js';
import mongoose from '../model/mongoose.js';
import { Tenant } from '../modules/tenancy.js';
import { User } from '../model/user.js';
import { handleWebhook } from '../services/billing_service.js';
import { mockTenantWork } from './helpers/tenant-work.js';

afterEach(() => mock.restoreAll());
test('invoice failures use legacy and current subscription references, including expanded IDs', async () => {
	const original = config.stripe.secretKey;
	config.stripe.secretKey = 'sk_test_local_fixture';
	const restore = mockTenantWork();
	try {
		const stripe = getStripe();
		let object;
		mock.method(stripe.webhooks, 'constructEvent', () => ({ type: 'invoice.payment_failed', created: 123, data: { object } }));
		mock.method(User, 'findOne', () => ({ select: () => ({ lean: async () => ({ host_id: 'host' }) }) }));
		const subscription = { id: 'sub_1', customer: 'cus_1', status: 'past_due', items: items() };
		mock.method(stripe.subscriptions, 'retrieve', async () => subscription);
		const session = { withTransaction: fn => fn(), endSession: async () => {} };
		mock.method(mongoose.connection, 'startSession', async () => session);
		const apply = mock.method(User, 'findOneAndUpdate', () => ({ select: async () => ({ _id: 'owner', host_id: 'host' }) }));
		const publish = mock.method(Tenant, 'updateOne', async () => ({ matchedCount: 1 }));
		for (const reference of [{ subscription: 'sub_1' }, { parent: { subscription_details: { subscription: 'sub_1' } } }, { parent: { subscription_details: { subscription: { id: 'sub_1' } } } }]) {
			object = { object: 'invoice', customer: 'cus_1', ...reference };
			await handleWebhook('', 'signature');
			const [filter, update, options] = apply.mock.calls.at(-1).arguments;
			assert.equal(filter.stripe_subscription_id, 'sub_1');
			assert.equal(filter.stripe_customer_id, 'cus_1');
			assert.deepEqual(filter.subscription_status.$in, ['active', 'trialing', 'past_due']);
			assert.equal(update.$set.subscription_status, 'past_due');
			assert.equal(options.session, session);
			const [, transition, publication] = publish.mock.calls.at(-1).arguments;
			assert.equal(transition[0].$set.plan, 'pro');
			assert.equal(publication.session, session);
		}
		subscription.status = 'active';
		await handleWebhook('', 'signature');
		subscription.status = 'past_due';
		subscription.items = items(price('foreign', 100));
		await handleWebhook('', 'signature');
		assert.equal(apply.mock.calls.length, 3);
		assert.equal(publish.mock.calls.length, 3);
	} finally { restore(); config.stripe.secretKey = original; }
});

test('linked renewals keep working after price changes and expiry retires only the matching checkout', async (t) => {
	const original = { ...config.stripe };
	const restore = mockTenantWork();
	t.after(() => { mock.restoreAll(); restore(); Object.assign(config.stripe, original); });
	Object.assign(config.stripe, { secretKey: 'test', freePriceId: '', proPriceId: 'intro_price' });
	const stripe = getStripe();
	const owner = { _id: 'owner', host_id: 'host', stripe_customer_id: 'cus_1' };
	const subscription = { object: 'subscription', id: 'sub_linked', customer: 'cus_1', status: 'active', items: items(catalogPrice('team', 'year')) };
	let event;
	mock.method(stripe.webhooks, 'constructEvent', () => event);
	mock.method(stripe.subscriptions, 'retrieve', async () => subscription);
	mock.method(User, 'findOne', filter => ({ select() { return this; }, lean: async () => filter.stripe_customer_id === 'cus_1' && (!filter.stripe_subscription_id || filter.stripe_subscription_id === subscription.id) ? owner : null }));
	mock.method(mongoose.connection, 'startSession', async () => ({ withTransaction: fn => fn(), endSession: async () => {} }));
	const clear = mock.method(User, 'updateOne', async () => ({}));
	const update = mock.method(User, 'findOneAndUpdate', () => ({ then: resolve => resolve(owner), select: async () => owner }));
	const publish = mock.method(Tenant, 'updateOne', async () => ({ matchedCount: 1 }));
	const deliver = async (type, object) => {
		event = { type, created: 123, data: { object } };
		await handleWebhook('', 'sig');
	};
	await deliver('customer.subscription.updated', { ...subscription, id: 'other' });
	await deliver('customer.subscription.updated', { ...subscription, customer: 'other' });
	await deliver('customer.subscription.updated', { ...subscription, metadata: { host_id: 'other' } });
	assert.equal(update.mock.callCount(), 0);
	await deliver('customer.subscription.updated', { ...subscription, items: items(price('unknown', 9900)) });
	assert.equal(update.mock.callCount(), 0);
	await deliver('customer.subscription.updated', subscription);
	assert.equal(publish.mock.calls.at(-1).arguments[1][0].$set.plan, 'team');
	await deliver('invoice.paid', { object: 'invoice', customer: 'cus_1', subscription: subscription.id });
	subscription.status = 'canceled';
	await deliver('customer.subscription.deleted', subscription);
	await deliver('invoice.paid', { object: 'invoice', customer: 'cus_1', subscription: subscription.id });
	assert.equal(update.mock.callCount(), 3);
	assert.equal(publish.mock.callCount(), 3);
	for (const call of update.mock.calls) {
		assert.equal(call.arguments[0].stripe_subscription_id, 'sub_linked');
		assert.equal(call.arguments[0].stripe_customer_id, 'cus_1');
	}
	const expired = { id: 'cs_old', mode: 'subscription', customer: 'cus_1', status: 'expired' };
	await deliver('checkout.session.expired', expired);
	await deliver('checkout.session.expired', { ...expired, metadata: { streamient_user_id: 'owner' } });
	assert.equal(clear.mock.callCount(), 1);
	assert.deepEqual(clear.mock.calls[0].arguments[0], { _id: 'owner', stripe_customer_id: 'cus_1', 'stripe_checkout_attempt.session_id': 'cs_old' });

	config.stripe.freePriceId = 'free';
	const free = { ...subscription, status: 'active', items: items(price('free', 0)) };
	await deliver('customer.subscription.updated', free);
	assert.equal(publish.mock.calls.at(-1).arguments[1][0].$set.plan, 'free');
	assert.equal(update.mock.calls.at(-1).arguments[1].$set.stripe_free_subscription_id, free.id);
	assert.equal(update.mock.calls.at(-1).arguments[1].$set.subscription_status, 'canceled');
	owner.stripe_free_subscription_id = free.id;
	await deliver('customer.subscription.updated', { ...subscription, status: 'active', items: items() });
	assert.equal(publish.mock.calls.at(-1).arguments[1][0].$set.plan, 'pro');
	assert.equal(clear.mock.calls.at(-1).arguments[0].stripe_free_subscription_id, free.id);
	await deliver('customer.subscription.deleted', { ...free, status: 'canceled' });
	assert.equal(clear.mock.calls.at(-1).arguments[0].stripe_customer_id, free.customer);
	assert.equal(publish.mock.callCount(), 5);
});

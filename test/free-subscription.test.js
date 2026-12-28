import { items, monthlyPrices, price } from './helpers/billing-prices.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import config from '../config.js';
import { User } from '../model/user.js';
import {
	buildFreeSubscriptionParams,
	cancelFreeSubscriptionForUser,
	ensureFreeSubscriptionForAccountHolder,
	isDeletionTrackingSubscription,
	resolvePlanFromSubscription,
} from '../services/billing_service.js';

const originalStripeConfig = { ...config.stripe };

beforeEach(() => {
	config.stripe.secretKey = 'sk_test_123';
	config.stripe.freePriceId = 'price_free';
	config.stripe.proPriceId = 'price_pro';
});

afterEach(() => {
	Object.assign(config.stripe, originalStripeConfig);
});

function subscriptionWithPrice(priceId, status = 'active') {
	return { id: 'sub_1', status, items: items(priceId === 'price_free' ? price(priceId, 0) : price(priceId, 4900, 'month', 'usd')) };
}

const tracking = { id: 'sub_free_old', customer: 'host-1', items: items(price('price_free', 0)) };

describe('isDeletionTrackingSubscription', () => {
	it('matches only the configured free price', () => {
		assert.equal(isDeletionTrackingSubscription(subscriptionWithPrice('price_free')), true);
		assert.equal(isDeletionTrackingSubscription(subscriptionWithPrice('price_pro')), false);
		assert.equal(isDeletionTrackingSubscription({}), false);
	});

	it('never matches when the free price is unconfigured', () => {
		config.stripe.freePriceId = '';
		assert.equal(isDeletionTrackingSubscription(subscriptionWithPrice('price_free')), false);
		assert.equal(isDeletionTrackingSubscription(subscriptionWithPrice('')), false);
	});
});

describe('resolvePlanFromSubscription with the free tracking price', () => {
	it('maps an entitled free-price subscription to free, not pro', () => {
		assert.equal(resolvePlanFromSubscription(subscriptionWithPrice('price_free', 'active')), 'free');
		assert.equal(resolvePlanFromSubscription(subscriptionWithPrice('price_free', 'trialing')), 'free');
	});

	it('preserves legacy Unlimited access as Team for the configured price only', () => {
		assert.equal(resolvePlanFromSubscription(subscriptionWithPrice('other_product')), 'free');
		assert.equal(resolvePlanFromSubscription(subscriptionWithPrice('price_pro')), 'team');
		assert.equal(resolvePlanFromSubscription(subscriptionWithPrice('price_pro', 'canceled')), 'free');
	});
});

describe('buildFreeSubscriptionParams', () => {
	it('subscribes the customer to the free price with tracking metadata', () => {
		const params = buildFreeSubscriptionParams(
			'host-1',
			{ _id: 'user-1', host_id: 'old-host' },
			{ host_id: 'host-1' },
		);
		assert.equal(params.customer, 'host-1');
		assert.deepEqual(params.items, [{ price: 'price_free' }]);
		assert.deepEqual(params.metadata, { plan: 'free', host_id: 'host-1', streamient_user_id: 'user-1' });
	});

	it('falls back to the user host_id without a tenant', () => {
		const params = buildFreeSubscriptionParams('host-2', { _id: 'user-2', host_id: 'host-2' });
		assert.equal(params.metadata.host_id, 'host-2');
	});
});

describe('ensureFreeSubscriptionForAccountHolder', () => {
	const owner = { _id: 'user-1', stripe_customer_id: 'host-1', host_id: 'host-1' };

	function makeStripe({ existing = [] } = {}) {
		const calls = { list: [], create: [], cancel: [] };
		const remote = new Map();
		return {
			calls, remote, prices: monthlyPrices(0),
			subscriptions: {
				list: async (params) => {
					calls.list.push(params);
					return { data: existing, has_more: false };
				},
				create: async (params, { idempotencyKey } = {}) => {
					calls.create.push({ params, idempotencyKey });
					const key = idempotencyKey || calls.create.length;
					if (!remote.has(key)) remote.set(key, { id: 'sub_free_' + (remote.size + 1) });
					return remote.get(key);
				},
				retrieve: async id => ({ ...tracking, id }),
				cancel: async (id) => calls.cancel.push(id),
			},
		};
	}

	function makeUserModel() {
		const state = { ...owner };
		const updates = [];
		return {
			state, updates,
			findOneAndUpdate(filter, update) {
				assert.equal(filter._id, state._id);
				assert.equal(filter.stripe_customer_id, state.stripe_customer_id);
				updates.push(update);
				let matched;
				if (Array.isArray(update)) {
					matched = !state.stripe_subscription_id || !filter.$or[1].subscription_status.$nin.includes(state.subscription_status);
					if (matched && !state.stripe_free_subscription_id) state.stripe_free_subscription_attempt ??= update[0].$set.stripe_free_subscription_attempt.$cond[2].$ifNull[1].$literal;
				} else if (filter['stripe_free_subscription_attempt.key']) {
					matched = filter['stripe_free_subscription_attempt.key'] === state.stripe_free_subscription_attempt?.key && !state.stripe_free_subscription_id;
					if (matched) Object.assign(state, update.$set);
				} else {
					matched = filter.$or[0]['stripe_free_subscription_attempt.key'] === state.stripe_free_subscription_attempt?.key || filter.$or[1].stripe_free_subscription_id === state.stripe_free_subscription_id;
					if (matched) {
						Object.assign(state, update.$set);
						for (const field in update.$unset) delete state[field];
					}
				}
				const value = matched ? { ...state } : null;
				return { select() { return this; }, lean: async () => value };
			},
			findById: () => ({ select() { return this; }, lean: async () => ({ ...state }) }),
			updateOne(filter, update) {
				if (filter.stripe_free_subscription_id === state.stripe_free_subscription_id) {
					for (const field in update.$unset) delete state[field];
				}
			},
		};
	}

	it('shares one creation across requests that all see an empty Stripe list', async () => {
		const stripe = makeStripe();
		const userModel = makeUserModel();
		const ids = await Promise.all(Array.from({ length: 8 }, () => ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel })));

		assert.equal(stripe.calls.list.length, 8);
		assert.equal(stripe.remote.size, 1);
		assert.ok(stripe.calls.create[0].idempotencyKey);
		assert.deepEqual([...new Set(ids)], ['sub_free_1']);
		assert.equal(await ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel }), 'sub_free_1');
		assert.equal(stripe.calls.list.length, 8);
	});

	it('validates a corrected price before reserving and recovers a legacy wrong-price request once', async () => {
		const stripe = makeStripe();
		const userModel = makeUserModel();
		const ensure = () => ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel });
		stripe.prices.retrieve = id => monthlyPrices(id === 'wrong' ? 4900 : 0).retrieve(id);
		config.stripe.freePriceId = 'wrong';
		await assert.rejects(ensure(), /Invalid Streamient/);
		assert.equal(userModel.updates.length, 0);
		userModel.state.stripe_free_subscription_attempt = { key: 'wrong-price-key', params: buildFreeSubscriptionParams(owner.stripe_customer_id, owner) };
		config.stripe.freePriceId = 'price_free';
		await Promise.all([ensure(), ensure()]);
		assert.equal(stripe.remote.size, 1);
		assert.notEqual(stripe.calls.create[0].idempotencyKey, 'wrong-price-key');
		assert.equal(stripe.calls.create[0].params.items[0].price, 'price_free');
		assert.equal(userModel.state.stripe_free_subscription_id, 'sub_free_1');
	});

	it('preserves an unresolved previous request if a remote subscription could already exist', async () => {
		const stripe = makeStripe({ existing: [{ id: 'old', status: 'active', customer: 'host-1', items: { data: [{ price: { id: 'old', unit_amount: 0 } }] } }] });
		const userModel = makeUserModel();
		userModel.state.stripe_free_subscription_attempt = { key: 'old-key', params: { customer: 'host-1', items: [{ price: 'old' }] } };
		await assert.rejects(ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel }), /mismatch/);
		assert.equal(stripe.calls.list.length, 0);
		stripe.prices.retrieve = id => monthlyPrices(id === 'old' ? 4900 : 0).retrieve(id);
		await assert.rejects(ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel }), /mismatch/);
		assert.equal(stripe.calls.list.length, 1);
		assert.equal(userModel.state.stripe_free_subscription_attempt.key, 'old-key');
		assert.equal(stripe.calls.create.length, 0);
	});

	it('retries a lost response using the same key and original parameters', async () => {
		const stripe = makeStripe();
		const userModel = makeUserModel();
		const create = stripe.subscriptions.create;
		stripe.subscriptions.create = async (...args) => {
			await create(...args);
			throw new Error('response lost');
		};
		await assert.rejects(ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel }), /response lost/);
		assert.ok(userModel.state.stripe_free_subscription_attempt.key);
		const user = new User({ stripe_free_subscription_attempt: userModel.state.stripe_free_subscription_attempt });
		assert.ok(user.stripe_free_subscription_attempt.key);
		assert.equal(user.toSafe().stripe_free_subscription_attempt, undefined);
		stripe.subscriptions.create = create;
		await ensureFreeSubscriptionForAccountHolder({ ...owner }, { host_id: 'changed' }, { stripe, userModel });
		assert.deepEqual(stripe.calls.create[1], stripe.calls.create[0]);
		assert.equal(stripe.remote.size, 1);
		assert.equal(userModel.state.stripe_free_subscription_attempt, undefined);
	});

	it('rotates after cancellation and ignores a delayed result from the previous attempt', async () => {
		const stripe = makeStripe();
		const userModel = makeUserModel();
		const ensure = () => ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel });
		const create = stripe.subscriptions.create;
		const pause = Promise.withResolvers();
		const started = Promise.withResolvers();
		stripe.subscriptions.create = async (...args) => {
			const subscription = await create(...args);
			started.resolve();
			await pause.promise;
			return subscription;
		};
		const delayed = ensure();
		await started.promise;
		stripe.subscriptions.create = create;
		assert.equal(await ensure(), 'sub_free_1');
		await cancelFreeSubscriptionForUser(owner._id, { stripe, userModel });
		assert.equal(await ensure(), 'sub_free_2');
		assert.notEqual(stripe.calls.create.at(-1).idempotencyKey, stripe.calls.create[0].idempotencyKey);
		pause.resolve();
		assert.equal(await delayed, null);
		assert.equal(userModel.state.stripe_free_subscription_id, 'sub_free_2');
		assert.deepEqual(stripe.calls.cancel, ['sub_free_1']);
	});

	it('skips a stale free request after upgrade and cancels an in-flight creation if the upgrade wins', async () => {
		const stripe = makeStripe();
		const userModel = makeUserModel();
		const ensure = () => ensureFreeSubscriptionForAccountHolder({ ...owner }, null, { stripe, userModel });
		const create = stripe.subscriptions.create;
		stripe.subscriptions.create = async (...args) => {
			Object.assign(userModel.state, { stripe_subscription_id: 'sub_paid', subscription_status: 'active' });
			return create(...args);
		};
		assert.equal(await ensure(), null);
		assert.deepEqual(stripe.calls.cancel, ['sub_free_1']);
		assert.equal(userModel.state.stripe_free_subscription_id, undefined);
		assert.equal(await ensure(), null);
		assert.equal(stripe.calls.create.length, 1);
	});

	it('creates the free subscription and stores only its id on the user', async () => {
		const user = { _id: 'user-1', host_id: 'host-1', stripe_customer_id: 'host-1', subscription_status: 'incomplete' };
		const stripe = makeStripe();
		const userModel = makeUserModel();

		const id = await ensureFreeSubscriptionForAccountHolder(user, { host_id: 'host-1' }, { stripe, userModel });

		assert.equal(id, 'sub_free_1');
		assert.equal(user.stripe_free_subscription_id, 'sub_free_1');
		assert.deepEqual(stripe.calls.list[0], { customer: 'host-1', price: 'price_free', status: 'active', limit: 1 });
		assert.equal(stripe.calls.create.length, 1);
		// Never touches subscription_status / stripe_subscription_id.
		assert.deepEqual(userModel.state, { ...owner, stripe_free_subscription_id: 'sub_free_1' });
	});

	it('reuses an existing active free subscription instead of creating one', async () => {
		const user = { _id: 'user-1', host_id: 'host-1', stripe_customer_id: 'host-1' };
		const stripe = makeStripe({ existing: [tracking] });
		const userModel = makeUserModel();

		const id = await ensureFreeSubscriptionForAccountHolder(user, null, { stripe, userModel });

		assert.equal(id, 'sub_free_old');
		assert.equal(stripe.calls.create.length, 0);
	});

	it('skips without any Stripe call when the id is already stored', async () => {
		const user = { _id: 'user-1', stripe_customer_id: 'host-1', stripe_free_subscription_id: 'sub_free_old' };
		const stripe = makeStripe();
		const userModel = makeUserModel();

		const id = await ensureFreeSubscriptionForAccountHolder(user, null, { stripe, userModel });

		assert.equal(id, 'sub_free_old');
		assert.equal(stripe.calls.list.length, 0);
		assert.equal(userModel.updates.length, 0);
	});

	it('returns null when Stripe or the free price is not configured', async () => {
		const user = { _id: 'user-1', stripe_customer_id: 'host-1' };
		config.stripe.freePriceId = '';
		assert.equal(await ensureFreeSubscriptionForAccountHolder(user, null, { stripe: makeStripe(), userModel: makeUserModel() }), null);

		config.stripe.freePriceId = 'price_free';
		config.stripe.secretKey = '';
		assert.equal(await ensureFreeSubscriptionForAccountHolder(user, null, { stripe: makeStripe(), userModel: makeUserModel() }), null);
	});

	it('returns null for accounts carrying a live paid subscription', async () => {
		for (const status of ['active', 'trialing', 'past_due']) {
			const user = { _id: 'user-1', stripe_customer_id: 'host-1', stripe_subscription_id: 'sub_paid', subscription_status: status };
			assert.equal(await ensureFreeSubscriptionForAccountHolder(user, null, { stripe: makeStripe(), userModel: makeUserModel() }), null);
		}
		// A canceled paid subscription no longer blocks tracking.
		const canceled = { _id: 'user-1', stripe_customer_id: 'host-1', stripe_subscription_id: 'sub_paid', subscription_status: 'canceled' };
		assert.equal(await ensureFreeSubscriptionForAccountHolder(canceled, null, { stripe: makeStripe(), userModel: makeUserModel() }), 'sub_free_1');
	});

	it('returns null when the user has no Stripe customer', async () => {
		const stripe = makeStripe();
		assert.equal(await ensureFreeSubscriptionForAccountHolder({ _id: 'user-1' }, null, { stripe, userModel: makeUserModel() }), null);
		assert.equal(stripe.calls.list.length, 0);
	});
});

describe('cancelFreeSubscriptionForUser', () => {
	function makeUserModel(user) {
		const updates = [];
		return {
			updates,
			findById: () => ({ select() { return this; }, lean: async () => user }),
			updateOne: async (filter, update) => updates.push({ filter, update }),
		};
	}

	it('cancels the stored free subscription and unsets the field', async () => {
		const canceled = [];
		const stripe = { subscriptions: { retrieve: async () => tracking, cancel: async (id) => canceled.push(id) } };
		const userModel = makeUserModel({ _id: 'user-1', stripe_customer_id: 'host-1', stripe_free_subscription_id: 'sub_free_1' });

		assert.equal(await cancelFreeSubscriptionForUser('user-1', { stripe, userModel }), true);
		assert.deepEqual(canceled, ['sub_free_1']);
		assert.deepEqual(userModel.updates, [{ filter: { _id: 'user-1', stripe_free_subscription_id: 'sub_free_1' }, update: { $unset: { stripe_free_subscription_id: '' } } }]);
	});

	it('tolerates already-canceled or missing subscriptions', async () => {
		for (const err of [
			Object.assign(new Error('No such subscription'), { code: 'resource_missing' }),
			new Error('This subscription has been canceled'),
		]) {
			const stripe = { subscriptions: { retrieve: async () => tracking, cancel: async () => { throw err; } } };
			const userModel = makeUserModel({ _id: 'user-1', stripe_customer_id: 'host-1', stripe_free_subscription_id: 'sub_free_1' });
			assert.equal(await cancelFreeSubscriptionForUser('user-1', { stripe, userModel }), true);
			assert.equal(userModel.updates.length, 1);
		}
	});

	it('rethrows unexpected Stripe errors', async () => {
		const stripe = { subscriptions: { retrieve: async () => tracking, cancel: async () => { throw new Error('rate limited'); } } };
		const userModel = makeUserModel({ _id: 'user-1', stripe_customer_id: 'host-1', stripe_free_subscription_id: 'sub_free_1' });
		await assert.rejects(() => cancelFreeSubscriptionForUser('user-1', { stripe, userModel }), /rate limited/);
	});

	it('refuses to cancel an unrelated, mixed or foreign subscription', async () => {
		const userModel = makeUserModel({ _id: 'user-1', stripe_customer_id: 'host-1', stripe_free_subscription_id: tracking.id });
		for (const change of [{ customer: 'another' }, { metadata: { streamient_user_id: 'someone' } }, { items: { data: [...tracking.items.data, { price: { id: 'another' } }] } }]) {
			const stripe = { subscriptions: { retrieve: async () => ({ ...tracking, ...change }), cancel: () => assert.fail('unrelated subscription canceled') } };
			await assert.rejects(cancelFreeSubscriptionForUser('user-1', { stripe, userModel }), /mismatch/);
		}
		assert.equal(userModel.updates.length, 0);
	});

	it('no-ops when no free subscription is stored', async () => {
		const userModel = makeUserModel({ _id: 'user-1' });
		assert.equal(await cancelFreeSubscriptionForUser('user-1', { stripe: {}, userModel }), false);
		assert.equal(userModel.updates.length, 0);
	});
});

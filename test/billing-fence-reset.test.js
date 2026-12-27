import { test } from 'node:test';
import assert from 'node:assert/strict';
import config from '../config.js';
import { planTransitionUpdate } from '../modules/tenant_limits.js';

import { applyCheckoutSubscriptionPlan } from '../services/billing_service.js';

// Faithful-enough simulation of the conditional findOneAndUpdate filter and the
// aggregation-pipeline update, mirroring real MongoDB semantics for the fields
// this service touches. `$$REMOVE` drops the field; `$ne` matches any value
// (including a missing one) that is not equal; the `$cond` keeps the event fence
// only when the matched document's stripe_subscription_id equals the incoming id.
function makeUserModel(initial) {
	const state = { _id: 'user-1', host_id: 'host-1', ...initial };
	const calls = [];
	return {
		calls,
		state,
		findOneAndUpdate(filter, pipeline, options) {
			calls.push({ filter, pipeline, options });
			const matched = matchesCheckoutFilter(state, filter);
			if (matched) applyCheckoutPipeline(state, pipeline);
			return { select() { return this; }, lean: async () => matched ? { ...state } : null };
		},
	};
}

function matchesCheckoutFilter(state, filter) {
	if (String(filter._id) !== String(state._id)) return false;
	if (filter.stripe_customer_id && filter.stripe_customer_id !== state.stripe_customer_id) return false;
	return filter.$or.some((clause) => {
		const idMatches = clause.stripe_subscription_id === null ? state.stripe_subscription_id == null : clause.stripe_subscription_id?.$ne !== undefined ? state.stripe_subscription_id !== clause.stripe_subscription_id.$ne : state.stripe_subscription_id === clause.stripe_subscription_id;
		const statusMatches = !clause.subscription_status || (clause.subscription_status.$in ? clause.subscription_status.$in.includes(state.subscription_status) : state.subscription_status === clause.subscription_status);
		return idMatches && statusMatches;
	});
}

function applyCheckoutPipeline(state, pipeline) {
	for (const stage of pipeline) {
		// A single `$set` stage evaluates every expression against the document
		// as it was BEFORE the stage, so capture the pre-stage subscription id.
		const originalStripeSubscriptionId = state.stripe_subscription_id;
		for (const [field, expr] of Object.entries(stage.$set || {})) {
			if (field === 'stripe_subscription_event_at' && expr?.$cond) {
				const [cond, keep] = expr.$cond;
				const subscriptionId = cond.$eq[1];
				const same = cond.$eq[0] === '$stripe_subscription_id' && originalStripeSubscriptionId === subscriptionId;
				const current = state[field];
				const kept = same && keep?.$ifNull && current !== undefined && current !== null;
				if (!kept) delete state[field];
				continue;
			}
			if (expr === '$$REMOVE') delete state[field];
			else state[field] = expr;
		}
	}
}

function makeTenantModel() {
	const plans = [];
	return {
		plans,
		updateOne(filter, update, options) { plans.push({ filter, update, options }); return { matchedCount: 1 }; },
	};
}

config.stripe.proPriceId = 'price_pro';
const activeSub = (id) => ({ id, status: 'active', trial_end: null, items: { data: [{ price: { id: 'price_pro' } }] } });

test('checkout apply never reactivates a canceled same subscription (deletion already committed)', async () => {
	const userModel = makeUserModel({ stripe_subscription_id: 'sub_1', subscription_status: 'canceled', stripe_subscription_event_at: 500 });
	const tenantModel = makeTenantModel();
	const user = await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel, tenantModel });

	assert.equal(user, null);
	assert.equal(userModel.state.subscription_status, 'canceled');
	assert.equal(userModel.state.stripe_subscription_id, 'sub_1');
	assert.equal(userModel.state.stripe_subscription_event_at, 500);
	assert.equal(tenantModel.plans.length, 0);
});

test('paid checkout retires its reservation so a later portal downgrade permits another checkout', async () => {
	const userModel = makeUserModel({ stripe_checkout_attempt: { session_id: 'cs_used' } });
	await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel, tenantModel: makeTenantModel() });
	assert.equal(userModel.state.stripe_checkout_attempt, undefined);
});

test('checkout apply allows a legitimate different subscription over a canceled one and clears the fence', async () => {
	const userModel = makeUserModel({ stripe_subscription_id: 'sub_1', subscription_status: 'canceled', stripe_subscription_event_at: 500 });
	const tenantModel = makeTenantModel();
	const user = await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_2'), undefined, { userModel, tenantModel });

	assert.ok(user);
	assert.equal(userModel.state.subscription_status, 'active');
	assert.equal(userModel.state.stripe_subscription_id, 'sub_2');
	assert.equal(userModel.state.stripe_subscription_event_at, undefined);
	assert.deepEqual(tenantModel.plans[0].update, planTransitionUpdate('pro'));
});

test('checkout apply keeps the event fence when re-applying the current active subscription', async () => {
	const userModel = makeUserModel({ stripe_subscription_id: 'sub_1', subscription_status: 'active', stripe_subscription_event_at: 100 });
	const tenantModel = makeTenantModel();
	const user = await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel, tenantModel });

	assert.ok(user);
	assert.equal(userModel.state.subscription_status, 'active');
	assert.equal(userModel.state.stripe_subscription_event_at, 100);
	assert.deepEqual(tenantModel.plans[0].update, planTransitionUpdate('pro'));
});

test('checkout apply clears the fence for a first-time subscription (no prior subscription)', async () => {
	const userModel = makeUserModel({ stripe_subscription_id: undefined, subscription_status: 'incomplete' });
	const tenantModel = makeTenantModel();
	const user = await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel, tenantModel });

	assert.ok(user);
	assert.equal(userModel.state.subscription_status, 'active');
	assert.equal(userModel.state.stripe_subscription_id, 'sub_1');
	assert.equal(userModel.state.stripe_subscription_event_at, undefined);
	assert.deepEqual(tenantModel.plans[0].update, planTransitionUpdate('pro'));
});

test('checkout apply publishes user and tenant in the same transaction session', async () => {
	const session = { marker: 'txn' };
	const userOptions = [];
	const tenantOptions = [];
	const userModel = {
		findOneAndUpdate(filter, pipeline, options) { userOptions.push(options); return { select() { return this; }, lean: async () => ({ host_id: 'host-1' }) }; },
	};
	const tenantModel = {
		updateOne(filter, update, options) { tenantOptions.push(options); return { matchedCount: 1 }; },
	};
	await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel, tenantModel, session });

	assert.equal(userOptions[0].session, session);
	assert.equal(tenantOptions[0].session, session);
});

for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete']) {
	test(`checkout cannot replace a different ${status} subscription`, async () => {
		const userModel = makeUserModel({ stripe_subscription_id: 'sub_current', subscription_status: status });
		const tenantModel = makeTenantModel();
		assert.equal(await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_old'), undefined, { userModel, tenantModel }), null);
		assert.equal(userModel.state.stripe_subscription_id, 'sub_current');
		assert.equal(tenantModel.plans.length, 0);
	});
}
for (const status of ['canceled', 'incomplete', 'past_due', 'unpaid']) {
	test(`checkout does not apply incoming ${status}`, async () => {
		const userModel = makeUserModel({});
		assert.equal(await applyCheckoutSubscriptionPlan('user-1', { id: 'sub_old', status }, undefined, { userModel }), null);
		assert.equal(userModel.calls.length, 0);
	});
}
test('stale same-subscription checkout cannot erase a payment failure', async () => {
	const userModel = makeUserModel({ stripe_subscription_id: 'sub_1', subscription_status: 'past_due' });
	assert.equal(await applyCheckoutSubscriptionPlan('user-1', activeSub('sub_1'), undefined, { userModel }), null);
});

test('checkout rejects a different Stripe customer and accepts an initial Stripe trial', async () => {
	const userModel = makeUserModel({ stripe_customer_id: 'cus_owner', subscription_status: 'trialing' });
	const tenantModel = makeTenantModel();
	const subscription = { ...activeSub('sub_trial'), status: 'trialing' };
	assert.equal(await applyCheckoutSubscriptionPlan('user-1', subscription, 'cus_other', { userModel, tenantModel }), null);
	assert.ok(await applyCheckoutSubscriptionPlan('user-1', subscription, 'cus_owner', { userModel, tenantModel }));
	assert.equal(tenantModel.plans.length, 1);
});

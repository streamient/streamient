import { randomUUID } from 'node:crypto';
import { acquireTenantWork, assertTenantAvailable } from '../modules/tenancy.js';
import { checkCloudPrice, getStripe, introEnd, isMonthlyPrice, isStandardPrice, standardPrice } from '../modules/stripe.js';
import mongoose from '../model/mongoose.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import config from '../config.js';
import { planTransitionUpdate } from '../modules/tenant_limits.js';

const terminalStatuses = ['canceled', 'incomplete_expired'];
const entitledStatuses = ['active', 'trialing', 'past_due'];

async function listDeletionBillingObjects(resource, params) {
	const items = [];
	let startingAfter;
	for (let page = 0; page < 1000; page++) {
		const result = await resource.list({ ...params, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
		if (!Array.isArray(result?.data) || typeof result.has_more !== 'boolean') throw new Error('Invalid Stripe pagination');
		items.push(...result.data);
		if (!result.has_more) return items;
		const lastId = result.data.at(-1)?.id;
		if (!lastId || lastId === startingAfter) throw new Error('Invalid Stripe pagination cursor');
		startingAfter = lastId;
	}
	throw new Error('Stripe pagination limit exceeded');
}

export function isDeletionTrackingSubscription(subscription, tenant, settings = config) {
	const prices = subscription?.items?.data;
	return Boolean((!tenant || matchesOwner(subscription?.metadata, { _id: tenant.owner, host_id: tenant.host_id })) && settings.stripe.freePriceId && prices?.length && !subscription.items.has_more && prices.every((item) => item.price?.id === settings.stripe.freePriceId && item.price.unit_amount === 0));
}

export async function checkAccountDeletionBilling(tenant, options = {}) {
	const settings = options.config || config;
	const user = options.user || await User.findById(tenant.owner).select('+stripe_customer_id +stripe_subscription_id +stripe_free_subscription_id subscription_status trial_source').lean();
	const knownSubscription = Boolean(user?.stripe_subscription_id || user?.stripe_free_subscription_id || ['active', 'past_due', 'unpaid', 'canceled', 'incomplete_expired', 'paused'].includes(user?.subscription_status) || (user?.subscription_status === 'trialing' && user?.trial_source !== 'no_card'));
	if (!settings.stripe.secretKey && !options.stripe) {
		if (user?.stripe_customer_id || knownSubscription) throw Object.assign(new Error('Unable to verify Stripe billing. Please try again later.'), { status: 503, code: 'billing_unavailable' });
		return { eligible: true, tracking_ids: [], customer_id: '' };
	}
	const stripe = options.stripe || getStripe();
	const customerId = user?.stripe_customer_id || tenant.host_id;
	let subscriptions;
	let schedules;
	try {
		const customer = await stripe.customers.retrieve(customerId);
		if (customer.deleted) return { eligible: true, tracking_ids: [], customer_id: '' };
		if (customer.metadata?.host_id && customer.metadata.host_id !== tenant.host_id) throw new Error('Stripe customer account mismatch');
		[subscriptions, schedules] = await Promise.all([
			listDeletionBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all', expand: ['data.discounts.source.coupon'] }),
			listDeletionBillingObjects(stripe.subscriptionSchedules, { customer: customerId }),
		]);
	} catch (error) {
		if (error?.code === 'resource_missing' && !knownSubscription && !user?.stripe_customer_id) return { eligible: true, tracking_ids: [], customer_id: '' };
		throw Object.assign(new Error('Unable to verify Stripe billing. Please try again later.'), { status: 503, code: 'billing_unavailable', cause: error });
	}
	const tracking = subscriptions.filter((subscription) => !terminalStatuses.includes(subscription.status) && isDeletionTrackingSubscription(subscription, tenant, settings));
	const blocking = subscriptions.some((subscription) => !terminalStatuses.includes(subscription.status) && !tracking.includes(subscription));
	if (blocking || schedules.some((schedule) => !['canceled', 'completed', 'released'].includes(schedule.status))) throw Object.assign(new Error('Cancel your subscription in Stripe first. Scheduled cancellation must finish before you can delete this account.'), { status: 409, code: 'subscription_not_canceled' });
	return { eligible: true, tracking_ids: tracking.map((subscription) => subscription.id), customer_id: customerId };
}

export async function cancelAccountTrackingSubscriptions(tenant, options = {}) {
	const billing = await checkAccountDeletionBilling(tenant, options);
	const stripe = options.stripe || (billing.customer_id ? getStripe() : null);
	if (billing.customer_id) {
		const sessions = await listDeletionBillingObjects(stripe.checkout.sessions, { customer: billing.customer_id, status: 'open', expand: ['data.line_items'] });
		for (const session of sessions) {
			if (!ownsCheckout(session, { _id: tenant.owner, host_id: tenant.host_id, stripe_customer_id: billing.customer_id })) continue;
			if (hasProPrice(session.line_items, options.config)) await stripe.checkout.sessions.expire(session.id);
		}
	}
	for (const id of billing.tracking_ids) {
		try { await stripe.subscriptions.cancel(id, { invoice_now: false, prorate: false }); } catch (error) { if (error?.code !== 'resource_missing') throw error; }
	}
	const checked = await checkAccountDeletionBilling(tenant, options);
	if (checked.tracking_ids.length) throw new Error('Stripe subscription cancellation is still pending');
	return checked;
}

export async function getSubscriptionCancellationPortalStatus(options = {}) {
	const stripe = options.stripe || getStripe();
	const portal = config.stripe.portalConfigId ? await stripe.billingPortal.configurations.retrieve(config.stripe.portalConfigId) : (await stripe.billingPortal.configurations.list({ is_default: true, limit: 1 })).data?.[0];
	return { enabled: portal?.active === true && portal?.features?.subscription_cancel?.enabled === true };
}

export const BILLING_SUBSCRIPTION_URL = `${config.appUrl.replace(/\/$/, '')}/settings/subscription`;

/**
 * Build the no-card 7-day Unlimited trial fields. Applied via the in-app
 * "Start Unlimited trial" action (POST /billing/trial), not at signup.
 */
export function buildHostedTrialFields(now = new Date(), trialDays = config.stripe.trialDays) {
    return {
        subscription_status: 'trialing',
        trial_source: 'no_card',
        trial_ends_at: new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000),
    };
}

function stripeId(reference) {
	return typeof reference === 'string' ? reference : reference?.id;
}

export function matchesOwner(metadata, user) {
	return (!metadata?.streamient_user_id || metadata.streamient_user_id === String(user._id)) && (!metadata?.kumbukum_user_id || metadata.kumbukum_user_id === String(user._id)) && (!metadata?.host_id || metadata.host_id === user.host_id);
}

function ownsCheckout(session, user) {
	return session.mode === 'subscription' && user.stripe_customer_id && stripeId(session.customer) === user.stripe_customer_id &&
		(session.metadata?.streamient_user_id || session.metadata?.kumbukum_user_id) === String(user._id) && matchesOwner(session.metadata, user);
}

export function hasManagedSubscription(user) {
	return Boolean(user?.stripe_customer_id && user.stripe_subscription_id && !terminalStatuses.includes(user.subscription_status));
}

function hasProPrice(items, settings = config) {
	const { proPriceId, freePriceId } = settings.stripe;
	const price = items?.data?.[0]?.price;
	return Boolean(proPriceId && proPriceId !== freePriceId && !items?.has_more && items?.data?.length === 1 && price?.id !== freePriceId && (price?.id === proPriceId || isStandardPrice(price)));
}

export function resolvePlanFromSubscription(subscription) {
	return entitledStatuses.includes(subscription?.status) && hasProPrice(subscription.items) ? 'pro' : 'free';
}

/** True when the subscription's price is the $0 Free tracking price. */
export function isFreePriceSubscription(subscription) {
    const priceId = subscription?.items?.data?.[0]?.price?.id || '';
    return Boolean(priceId && config.stripe.freePriceId && priceId === config.stripe.freePriceId);
}

export function resolveCheckoutPriceId() {
	return config.stripe.proPriceId;
}

export function resolveCheckoutPlan() {
	return 'pro';
}

function stringifyId(value) {
	if (!value) return '';
	return value.toString ? value.toString() : String(value);
}

function isStripeCustomerExistsError(err) {
	const code = err?.code || err?.raw?.code;
	if (code === 'resource_already_exists') return true;
	return typeof err?.message === 'string' && err.message.toLowerCase().includes('already exists');
}

export function buildStripeCustomerParams(user, tenant = null) {
	const hostId = stringifyId(tenant?.host_id || user?.host_id);
	if (!hostId) {
		throw new Error('host_id is required to create a Stripe customer');
	}
	if (!user?.email) {
		throw new Error('email is required to create a Stripe customer');
	}
	if (!user?.name) {
		throw new Error('name is required to create a Stripe customer');
	}

	return {
		id: hostId,
		email: user.email,
		name: user.name,
		metadata: {
			'Customer Type': 'streamient',
			host_id: hostId,
			tenant_id: stringifyId(tenant?._id || user.tenant),
			streamient_user_id: stringifyId(user._id),
		},
	};
}

export async function ensureStripeCustomerForAccountHolder(user, tenant = null, options = {}) {
	if (!user) {
		throw new Error('user is required to create a Stripe customer');
	}
	if (user.stripe_customer_id) {
		return user.stripe_customer_id;
	}

	const release = !options.userModel || options.userModel === User ? await acquireTenantWork(tenant?.host_id || user.host_id) : null;
	try {
	const stripe = options.stripe || getStripe();
	const userModel = options.userModel || User;
	const customerParams = buildStripeCustomerParams(user, tenant);
	let stripeCustomer;

	try {
		stripeCustomer = await stripe.customers.create(customerParams);
	} catch (err) {
		if (!isStripeCustomerExistsError(err)) {
			throw err;
		}
		stripeCustomer = await stripe.customers.retrieve(customerParams.id);
	}

	if (stripeCustomer?.deleted || !matchesOwner(stripeCustomer?.metadata, user)) throw new Error('Stripe customer account mismatch');
	const customerId = stripeCustomer?.id || customerParams.id;
	await userModel.findByIdAndUpdate(user._id, { stripe_customer_id: customerId });
	user.stripe_customer_id = customerId;
	return customerId;
	} finally { if (release) await release(); }
}

export function buildFreeSubscriptionParams(customerId, user, tenant = null) {
	return {
		customer: customerId,
		items: [{ price: config.stripe.freePriceId }],
		metadata: {
			plan: 'free',
			host_id: stringifyId(tenant?.host_id || user?.host_id),
			streamient_user_id: stringifyId(user._id),
		},
	};
}

/**
 * Subscribe a Free account holder to the $0 tracking price so every customer
 * shows up in Stripe. Recorded only in stripe_free_subscription_id — never in
 * stripe_subscription_id/subscription_status, which stay reserved for paid
 * subscriptions (and would otherwise block checkout). No-op unless Stripe and
 * STRIPE_FREE_PRICE_ID are configured. The caller must pass a user doc with
 * stripe_customer_id selected; there is deliberately no fallback customer
 * creation here (a legacy cus_* customer whose field simply wasn't selected
 * would end up with a duplicate host_id customer).
 */
export async function ensureFreeSubscriptionForAccountHolder(user, tenant = null, options = {}) {
	if (!user) {
		throw new Error('user is required to create a free subscription');
	}
	if (!config.stripe.secretKey || !config.stripe.freePriceId) return null;
	if (user.stripe_free_subscription_id) return user.stripe_free_subscription_id;
	// Accounts carrying a live paid subscription need no tracking subscription.
	// No-card trials have no stripe_subscription_id, so they still get one.
	if (user.stripe_subscription_id && entitledStatuses.includes(user.subscription_status)) return null;
	const customerId = user.stripe_customer_id;
	if (!customerId) return null;

	const release = !options.userModel || options.userModel === User ? await acquireTenantWork(tenant?.host_id || user.host_id) : null;
	try {
		const stripe = options.stripe || getStripe();
		const userModel = options.userModel || User;
		const owner = { _id: user._id, stripe_customer_id: customerId };
		const candidate = { key: randomUUID(), params: buildFreeSubscriptionParams(customerId, user, tenant) };
		await checkCloudPrice(stripe, candidate.params.items[0].price, 0);
		const eligible = { ...owner, $or: [{ stripe_subscription_id: null }, { subscription_status: { $nin: entitledStatuses } }] };
		// Reserve before listing. Concurrent callers and retries share the exact Stripe request.
		const pending = { $ifNull: ['$stripe_free_subscription_attempt', { $literal: candidate }] };
		const reserved = await userModel.findOneAndUpdate(
			eligible,
			[{ $set: { stripe_free_subscription_attempt: { $cond: ['$stripe_free_subscription_id', '$$REMOVE', pending] } } }],
			{ new: true, updatePipeline: true },
		).select('+stripe_free_subscription_attempt +stripe_free_subscription_id').lean();
		if (!reserved) return null;
		if (reserved.stripe_free_subscription_id) {
			user.stripe_free_subscription_id = reserved.stripe_free_subscription_id;
			return user.stripe_free_subscription_id;
		}
		let attempt = reserved.stripe_free_subscription_attempt;
		if (attempt.params.customer !== customerId) throw new Error('Stripe customer account mismatch');
		if (attempt.params.items[0].price !== candidate.params.items[0].price) {
			// Legacy requests reserved before price validation. A valid old price may still have a request in flight.
			const previous = await stripe.prices.retrieve(attempt.params.items[0].price).catch(error => {
				if (error.code !== 'resource_missing') throw error;
			});
			if (previous?.active && isMonthlyPrice(previous) && previous.unit_amount === 0) throw new Error('Stripe tracking subscription mismatch');
			const subscriptions = await listDeletionBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all' });
			if (subscriptions.some(sub => !terminalStatuses.includes(sub.status) && !isOwnedTracking(sub, user))) throw new Error('Stripe tracking subscription mismatch');
			const replaced = await userModel.findOneAndUpdate({ ...eligible, stripe_free_subscription_id: null, 'stripe_free_subscription_attempt.key': attempt.key }, { $set: { stripe_free_subscription_attempt: candidate } }, { new: true }).select('+stripe_free_subscription_attempt').lean();
			if (!replaced) return null;
			attempt = replaced.stripe_free_subscription_attempt;
		}
		const existing = await stripe.subscriptions.list({ customer: customerId, price: attempt.params.items[0].price, status: 'active', limit: 1 });
		const tracking = existing.data[0];
		if (tracking && !isOwnedTracking(tracking, user)) throw new Error('Stripe tracking subscription mismatch');
		const subscription = tracking || await stripe.subscriptions.create(attempt.params, { idempotencyKey: attempt.key });

		// Retire only this attempt. A delayed response must never restore a canceled subscription.
		const stored = await userModel.findOneAndUpdate(
			{ ...owner, $or: [{ 'stripe_free_subscription_attempt.key': attempt.key }, { stripe_free_subscription_id: subscription.id }] },
			{ $set: { stripe_free_subscription_id: subscription.id }, $unset: { stripe_free_subscription_attempt: '' } },
			{ new: true },
		).select('+stripe_subscription_id +stripe_customer_id +stripe_free_subscription_id').lean();
		if (!stored) return null;
		// Checkout may have completed before the new tracking ID was available to cancel.
		if (stored.stripe_subscription_id && entitledStatuses.includes(stored.subscription_status)) {
			await cancelFreeSubscriptionForUser(user._id, { stripe, userModel, owner: stored });
			return null;
		}
		user.stripe_free_subscription_id = subscription.id;
		return subscription.id;
	} finally { if (release) await release(); }
}

/**
 * Cancel the $0 tracking subscription (used when a paid subscription takes
 * over). Tolerates already-canceled/missing subscriptions so webhook retries
 * stay idempotent.
 */
export async function cancelFreeSubscriptionForUser(userId, options = {}) {
	const userModel = options.userModel || User;
	const owner = options.owner || await userModel.findById(userId).select('host_id +stripe_customer_id +stripe_free_subscription_id').lean();
	const subscriptionId = owner?.stripe_free_subscription_id;
	if (!subscriptionId) return false;
	const stripe = options.stripe || getStripe();
	try {
		const subscription = await stripe.subscriptions.retrieve(subscriptionId);
		if (!owner.stripe_customer_id || !isOwnedTracking(subscription, owner)) throw new Error('Stripe tracking subscription mismatch');
		if (!terminalStatuses.includes(subscription.status)) await stripe.subscriptions.cancel(subscriptionId);
	} catch (err) {
		const code = err?.code || err?.raw?.code;
		if (code !== 'resource_missing' && !/canceled/i.test(err?.message || '')) throw err;
	}
	await userModel.updateOne({ _id: userId, stripe_free_subscription_id: subscriptionId }, { $unset: { stripe_free_subscription_id: '' } });
	return true;
}

/** Checkout can fill an empty slot or replace a terminal subscription, never a live different one. */
function buildCheckoutApplyFilter(userId, subscription, stripeCustomerId) {
	const subscriptionId = subscription.id;
	return {
		_id: userId,
		...(stripeCustomerId ? { stripe_customer_id: stripeCustomerId } : {}),
		$or: [
			{ stripe_subscription_id: subscriptionId, subscription_status: subscription.status },
			{ stripe_subscription_id: { $ne: subscriptionId }, subscription_status: { $in: ['canceled', 'incomplete_expired'] } },
			{ stripe_subscription_id: null },
		],
	};
}

/**
 * Pipeline update for a Checkout apply. Clears the per-subscription event fence
 * only when the applied subscription differs from the one currently stored (a
 * real new subscription); re-applying the same subscription keeps the fence so a
 * delayed older event stays blocked. Decided from the matched document itself,
 * not a stale pre-read.
 */
function buildCheckoutApplyUpdate(subscription, stripeCustomerId = undefined) {
	return [
		{
			$set: {
				...buildSubscriptionUserUpdate(subscription, stripeCustomerId),
				stripe_checkout_attempt: '$$REMOVE',
				...(subscription.start_date && { stripe_intro_ends_at: { $ifNull: ['$stripe_intro_ends_at', introEnd(subscription.start_date)] } }),
				stripe_subscription_event_at: {
					$cond: [
						{ $eq: ['$stripe_subscription_id', subscription.id] },
						{ $ifNull: ['$stripe_subscription_event_at', '$$REMOVE'] },
						'$$REMOVE',
					],
				},
			},
		},
	];
}

/**
 * Apply a Checkout subscription to the owner's user and the tenant's plan in one
 * atomic unit (conditional User write + Tenant plan write). Callers pass a
 * transaction `session`; Stripe I/O and reads stay outside.
 */
export async function applyCheckoutSubscriptionPlan(userId, subscription, stripeCustomerId = undefined, { userModel = User, tenantModel = Tenant, session } = {}) {
	if (!subscription?.id || !['active', 'trialing'].includes(subscription.status) || !hasProPrice(subscription.items)) return null;
	const user = await userModel.findOneAndUpdate(
		buildCheckoutApplyFilter(userId, subscription, stripeCustomerId),
		buildCheckoutApplyUpdate(subscription, stripeCustomerId),
		{ returnDocument: 'after', updatePipeline: true, ...(session ? { session } : {}) },
	).select('+stripe_customer_id +stripe_free_subscription_id').lean();
	if (!user?.host_id) return null;
	await publishTenantPlan(user.host_id, resolvePlanFromSubscription(subscription), { owner: user._id, tenantModel, session });
	return user;
}

export async function applySubscriptionToUser(userId, subscription, stripeCustomerId = undefined, options = {}) {
	const userModel = options.userModel || User;
	const owner = options.owner || await userModel.findById(userId).select('host_id').lean();
	if (!owner) return null;
	await assertTenantAvailable(owner.host_id);
	return runSubscriptionEventTransaction((session) =>
		applyCheckoutSubscriptionPlan(userId, subscription, stripeCustomerId, { userModel, tenantModel: options.tenantModel || Tenant, session }));
}

export function buildCheckoutSessionParams(user, customerId, priceId, offerEnd = user.stripe_intro_ends_at) {
	const metadata = { streamient_user_id: String(user._id), host_id: user.host_id };
	if (offerEnd) metadata.streamient_intro_end = String(offerEnd);
	return {
		customer: customerId,
		mode: 'subscription',
		payment_method_collection: 'always',
		line_items: [{ price: priceId, quantity: 1 }],
		success_url: `${config.appUrl.replace(/\/$/, '')}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
		cancel_url: BILLING_SUBSCRIPTION_URL,
		metadata,
		subscription_data: { metadata },
		integration_identifier: 'streamient_unlimited_qnswyjre',
	};
}

export function buildPortalSessionParams(user, customerId = user.stripe_customer_id) {
	return {
		customer: customerId,
		return_url: BILLING_SUBSCRIPTION_URL,
		...(config.stripe.portalConfigId && { configuration: config.stripe.portalConfigId }),
	};
}

export function buildSubscriptionUserUpdate(subscription, stripeCustomerId = undefined) {
	const update = {
		stripe_subscription_id: subscription.id,
		subscription_status: subscription.status,
		trial_source: subscription.trial_end ? 'stripe' : null,
		trial_ends_at: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
		trial_reminder_3d_sent_at: null,
		trial_reminder_24h_sent_at: null,
		trial_locked_at: null,
	};
	if (stripeCustomerId) {
		update.stripe_customer_id = stripeCustomerId;
	}
	return update;
}

/**
 * Ordering guard for Stripe subscription events. A write only matches when the
 * incoming event is newer than the last event already recorded for that
 * subscription. The conditional write is atomic across replicas, so a delayed
 * older event can never overwrite newer persisted state.
 *
 * Cancellation is terminal: a `deleted` event ties (same `event.created`
 * second) with a prior `updated` and must still win, so the terminal path uses
 * `$lte` while non-terminal `updated` events stay strictly `$lt`.
 */
function buildSubscriptionEventFilter(subscriptionId, eventCreated, terminal, customerId) {
	const ordered = terminal
		? { stripe_subscription_event_at: { $lte: eventCreated } }
		: { stripe_subscription_event_at: { $lt: eventCreated } };
	return {
		stripe_subscription_id: subscriptionId,
		...(customerId && { stripe_customer_id: customerId }),
		$or: [
			ordered,
			{ stripe_subscription_event_at: { $exists: false } },
		],
	};
}

/**
 * Apply a customer.subscription.updated event only when it is newer than the
 * last event recorded for that subscription. Returns the updated user, or null
 * when the event is stale and was ignored.
 */
export async function applySubscriptionUpdatedEvent(subscription, eventCreated, options = {}) {
	const userModel = options.userModel || User;
	return userModel.findOneAndUpdate(
		buildSubscriptionEventFilter(subscription.id, eventCreated, false, stripeId(subscription.customer)),
		{ $set: { ...buildSubscriptionUserUpdate(subscription), stripe_subscription_event_at: eventCreated } },
		{ returnDocument: 'after', ...(options.session ? { session: options.session } : {}) },
	).select('+stripe_free_subscription_id');
}

/**
 * Apply a customer.subscription.deleted event only when it is newer than (or
 * ties with) the last event recorded for that subscription. Returns the updated
 * user, or null when the event is stale and was ignored.
 */
export async function applySubscriptionDeletedEvent(subscription, eventCreated, options = {}) {
	const userModel = options.userModel || User;
	return userModel.findOneAndUpdate(
		buildSubscriptionEventFilter(subscription.id, eventCreated, true, stripeId(subscription.customer)),
		{ $set: {
			subscription_status: 'canceled',
			...(options.tracking && { stripe_free_subscription_id: subscription.id }),
			trial_source: null,
			trial_ends_at: null,
			trial_reminder_3d_sent_at: null,
			trial_reminder_24h_sent_at: null,
			trial_locked_at: null,
			stripe_subscription_event_at: eventCreated,
		} },
		{ returnDocument: 'after', ...(options.session ? { session: options.session } : {}) },
	).select('+stripe_customer_id +stripe_free_subscription_id');
}

/**
 * Mark a subscription past_due only when the invoice's subscription is still the
 * user's current, entitled subscription and the payment_failed event is newer
 * than the last applied subscription event. Repeated failures advance the
 * timestamp even when already past_due. A delayed payment_failed for a
 * canceled subscription must never restore entitled (past_due) state.
 */
export async function applyInvoicePaymentFailed(subscriptionId, eventCreated, options = {}) {
	const userModel = options.userModel || User;
	return userModel.findOneAndUpdate(
		{
			...buildSubscriptionEventFilter(subscriptionId, eventCreated, false, options.customerId),
			subscription_status: { $in: entitledStatuses },
		},
		{ $set: { subscription_status: 'past_due', stripe_subscription_event_at: eventCreated } },
		{ returnDocument: 'after' },
	);
}

/**
 * Write the tenant's plan for a subscription publication. Kept as the shared
 * publication root so the User/Tenant pair stays one atomic unit for both the
 * webhook event path and the Checkout apply path.
 */
async function publishTenantPlan(hostId, plan, { owner, tenantModel = Tenant, session } = {}) {
	const result = await tenantModel.updateOne({ host_id: hostId, owner }, planTransitionUpdate(plan), { updatePipeline: true, ...(session ? { session } : {}) });
	if (!result.matchedCount) throw new Error('Billing owner is unavailable');
}

/**
 * Apply a subscription.updated/deleted event to the owner's user and the
 * tenant's plan in one atomic unit. Callers pass a transaction `session` so the
 * conditional User write and the Tenant plan write cannot interleave with a
 * concurrent newer event; external Stripe calls run outside the transaction.
 */
export async function applySubscriptionPlanEvent(subscription, eventCreated, { terminal = false, userModel = User, tenantModel = Tenant, session } = {}) {
	// The portal can move the same Stripe subscription onto the $0 price.
	const tracking = !terminal && isDeletionTrackingSubscription(subscription);
	const user = terminal || tracking
		? await applySubscriptionDeletedEvent(subscription, eventCreated, { userModel, session, tracking })
		: await applySubscriptionUpdatedEvent(subscription, eventCreated, { userModel, session });
	if (user?.host_id) {
		const paid = !terminal && !tracking && entitledStatuses.includes(subscription.status);
		if (paid && user.stripe_free_subscription_id === subscription.id) {
			await userModel.updateOne({ _id: user._id, stripe_free_subscription_id: subscription.id }, { $unset: { stripe_free_subscription_id: '' } }, { session });
		}
		await publishTenantPlan(user.host_id, paid ? 'pro' : 'free', { owner: user._id, tenantModel, session });
	}
	return user;
}

/**
 * Run a write-only subscription publication in a MongoDB transaction. Only the
 * conditional User write and the Tenant plan write belong inside; Stripe I/O and
 * other reads stay outside so the transaction is short and never holds a lease.
 */
async function runSubscriptionEventTransaction(callback) {
	const session = await mongoose.connection.startSession();
	try {
		return await session.withTransaction(() => callback(session));
	} finally {
		await session.endSession();
	}
}

function billingConflict(message = 'We could not match this billing account to Streamient. Please contact support.') {
	return Object.assign(new Error(message), { code: 'billing_conflict' });
}

function isOwnedTracking(subscription, user) {
	return stripeId(subscription.customer) === user.stripe_customer_id && isDeletionTrackingSubscription(subscription) && matchesOwner(subscription.metadata, user);
}

// The portal exposes every subscription. Reject incompatible history before accepting payment.
function checkBillingHistory(subscriptions, user, product, paid) {
	let firstStart;
	for (const sub of subscriptions) {
		if (sub === paid) continue;
		const earlier = sub.start_date > 0 && (!firstStart || sub.start_date < firstStart);
		if (isOwnedTracking(sub, user)) {
			// The portal can switch a paid subscription to Free in place. Signup trackers never hold the paid ID.
			if (earlier && user.subscription_status === 'canceled' && sub.id && sub.id === user.stripe_subscription_id) firstStart = sub.start_date;
			continue;
		}
		if (!matchesOwner(sub.metadata, user)) throw billingConflict();
		if (!terminalStatuses.includes(sub.status)) {
			if (!paid && hasProPrice(sub.items)) throw billingConflict('You have an existing subscription. Refresh billing or contact support.');
			throw billingConflict();
		}
		const price = sub.items?.data?.[0]?.price;
		if (stripeId(sub.customer) !== user.stripe_customer_id || sub.items?.has_more || sub.items?.data?.length !== 1 || !price) throw billingConflict();
		const linkedLegacy = sub.metadata?.host_id && (sub.metadata.streamient_user_id || sub.metadata.kumbukum_user_id);
		if (!hasProPrice(sub.items) && !(product && stripeId(price.product) === product) && !linkedLegacy) throw billingConflict();
		if (earlier && sub.status === 'canceled' && price.unit_amount > 0) firstStart = sub.start_date;
	}
	return firstStart;
}

export async function createCheckoutSession(user, options = {}) {
	const intro = resolveCheckoutPriceId();
	if (!intro || intro === config.stripe.freePriceId) throw new Error('Invalid Stripe Pro price configuration');
	if (user.stripe_subscription_id && !terminalStatuses.includes(user.subscription_status)) throw billingConflict('Manage your existing subscription in the billing portal.');
	const userModel = options.userModel || User;
	const release = userModel === User ? await acquireTenantWork(options.tenant?.host_id || user.host_id) : null;
	try {
		const stripe = options.stripe || getStripe();
		const price = user.stripe_intro_ends_at && user.stripe_intro_ends_at <= Date.now() / 1000 ? await stripe.prices.retrieve(intro) : await checkCloudPrice(stripe, intro, 4900);
		const customerId = await ensureStripeCustomerForAccountHolder(user, options.tenant, { stripe, userModel });
		for (let retry = 0; retry < 2; retry++) {
			const subscriptions = await listDeletionBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all' });
			const firstStart = checkBillingHistory(subscriptions, user, stripeId(price.product));
			const offerEnd = user.stripe_intro_ends_at || (firstStart && introEnd(firstStart));
			const priceId = offerEnd && offerEnd <= Date.now() / 1000 ? (await standardPrice(stripe, stripeId(price.product))).id : intro;
			const sessions = await listDeletionBillingObjects(stripe.checkout.sessions, { customer: customerId, status: 'open' });
			const open = sessions.filter((session) => ownsCheckout(session, user));
			if (open.length > 1) throw billingConflict('Multiple open checkout sessions require billing support.');
			const now = Math.floor(Date.now() / 1000);
			const candidate = { key: randomUUID(), session_id: open[0]?.id, params: { ...buildCheckoutSessionParams(user, customerId, priceId, offerEnd), expires_at: now + 3600 } };
			// Concurrent requests must use the same reservation and exact Stripe parameters.
			const fields = { stripe_checkout_attempt: { $ifNull: ['$stripe_checkout_attempt', { $literal: candidate }] } };
			if (offerEnd && !user.stripe_intro_ends_at) fields.stripe_intro_ends_at = { $ifNull: ['$stripe_intro_ends_at', offerEnd] };
			const reserved = await userModel.findOneAndUpdate({ _id: user._id, stripe_customer_id: customerId, $or: [{ stripe_subscription_id: null }, { subscription_status: { $in: terminalStatuses } }] }, [{ $set: fields }], { new: true, updatePipeline: true }).select('+stripe_checkout_attempt').lean();
			if (!reserved) throw billingConflict('Billing changed. Refresh your subscription settings.');
			const attempt = reserved.stripe_checkout_attempt;
			const filter = { _id: user._id, 'stripe_checkout_attempt.key': attempt.key };
			let sessionId = attempt.session_id || open[0]?.id;
			if (!sessionId && attempt.params.expires_at > now + 1800) {
				if (!ownsCheckout(attempt.params, user) || attempt.params.line_items[0]?.price !== priceId) throw billingConflict();
				const created = await stripe.checkout.sessions.create(attempt.params, { idempotencyKey: attempt.key });
				sessionId = created.id;
				await userModel.updateOne(filter, { $set: { 'stripe_checkout_attempt.session_id': sessionId } });
			}
			if (sessionId) {
				const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
				if (!ownsCheckout(session, user)) throw billingConflict();
				if (session.status === 'open' && session.url) {
					if (!hasProPrice(session.line_items) || session.line_items.data[0].price.id !== priceId) throw billingConflict();
					return session.url;
				}
				if (session.status !== 'expired') {
					const subscription = session.subscription && await stripe.subscriptions.retrieve(stripeId(session.subscription));
					if (session.status !== 'complete' || !terminalStatuses.includes(subscription?.status)) throw billingConflict('Checkout is already complete. Refresh your subscription settings.');
				}
			}
			// Stripe cannot create a session with less than 30 minutes remaining. Retire only this attempt.
			await userModel.updateOne(filter, { $unset: { stripe_checkout_attempt: '' } });
		}
		throw billingConflict('Checkout expired. Please try again.');
	} finally { if (release) await release(); }
}

export async function createPortalSession(user, options = {}) {
	if (!hasManagedSubscription(user)) throw billingConflict();
	const release = !options.userModel || options.userModel === User ? await acquireTenantWork(options.tenant?.host_id || user.host_id) : null;
	try {
		const stripe = options.stripe || getStripe();
		const subscriptions = await listDeletionBillingObjects(stripe.subscriptions, { customer: user.stripe_customer_id, status: 'all' });
		const paid = subscriptions.find((subscription) => subscription.id === user.stripe_subscription_id);
		// The portal exposes the whole customer. Never open it for a different product.
		if (!paid || terminalStatuses.includes(paid.status) || stripeId(paid.customer) !== user.stripe_customer_id || !matchesOwner(paid.metadata, user) || isFreePriceSubscription(paid) || paid.items?.has_more || paid.items?.data?.length !== 1 || !(paid.items.data[0].price?.unit_amount > 0)) throw billingConflict();
		checkBillingHistory(subscriptions, user, stripeId(paid.items.data[0].price.product), paid);
		return (await stripe.billingPortal.sessions.create(buildPortalSessionParams(user))).url;
	} finally { if (release) await release(); }
}

// The browser return and Stripe webhook can arrive in either order.
export async function fulfillCheckoutSession(user, session, stripe) {
	if (!ownsCheckout(session, user) || session.status !== 'complete' || !['paid', 'no_payment_required'].includes(session.payment_status) || !session.subscription) return;
	const subscriptionId = stripeId(session.subscription);
	const subscription = await stripe.subscriptions.retrieve(subscriptionId);
	if (subscription.id !== subscriptionId || stripeId(subscription.customer) !== user.stripe_customer_id || !matchesOwner(subscription.metadata, user) || !hasProPrice(subscription.items)) return;
	const applied = await applySubscriptionToUser(user._id, subscription, user.stripe_customer_id, { owner: user });
	if (applied) await cancelFreeSubscriptionForUser(user._id, { stripe, owner: applied });
}

export async function handleWebhook(rawBody, sig) {
	const stripe = getStripe();
	const event = stripe.webhooks.constructEvent(rawBody, sig, config.stripe.webhookSecret);
	const object = event.data.object;
	const customerId = stripeId(object.customer);
	const checkout = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired'].includes(event.type);
	const subscriptionId = stripeId(object.object === 'subscription' ? object.id : (object.parent?.subscription_details?.subscription || object.subscription));
	if (!customerId || (!checkout && !subscriptionId)) return;
	if (event.type === 'customer.subscription.deleted' && isDeletionTrackingSubscription(object)) {
		await User.updateOne({ stripe_customer_id: customerId, stripe_free_subscription_id: subscriptionId }, { $unset: { stripe_free_subscription_id: '' } });
		return;
	}
	const user = await User.findOne({ stripe_customer_id: customerId, ...(!checkout && { stripe_subscription_id: subscriptionId }) }).select('host_id +stripe_customer_id').lean();
	if (!user?.host_id || !matchesOwner(object.metadata, user)) return;
	let release;
	try { release = await acquireTenantWork(user.host_id); } catch (error) { if (error.code === 'account_unavailable') return; throw error; }
	try {
		if (event.type === 'checkout.session.expired') {
			if (ownsCheckout(object, user) && object.id && object.status === 'expired') await User.updateOne({ _id: user._id, stripe_customer_id: customerId, 'stripe_checkout_attempt.session_id': object.id }, { $unset: { stripe_checkout_attempt: '' } });
			return;
		}
		if (checkout) return await fulfillCheckoutSession(user, object, stripe);
		if (event.type === 'invoice.payment_failed') return await applyInvoicePaymentFailed(subscriptionId, event.created, { customerId });
		if (!['customer.subscription.updated', 'customer.subscription.deleted', 'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.paid'].includes(event.type)) return;
		const subscription = event.type === 'invoice.paid' ? await stripe.subscriptions.retrieve(subscriptionId) : object;
		if (event.type === 'invoice.paid' && !['active', 'trialing'].includes(subscription.status)) return;
		if (subscription.id !== subscriptionId || stripeId(subscription.customer) !== customerId || !matchesOwner(subscription.metadata, user)) return;
		if (isFreePriceSubscription(subscription) && !isDeletionTrackingSubscription(subscription)) return;
		const terminal = event.type === 'customer.subscription.deleted';
		const applied = await runSubscriptionEventTransaction((session) => applySubscriptionPlanEvent(subscription, event.created, { terminal, session }));
		if (terminal && applied?.host_id) await ensureFreeSubscriptionForAccountHolder(applied, null, { stripe });
	} finally { await release(); }
}

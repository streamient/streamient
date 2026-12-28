import { randomUUID } from 'node:crypto';
import { acquireTenantWork, assertTenantAvailable } from '../modules/tenancy.js';
import { checkFreePrice, checkoutPrice, getStripe, isFreePrice, paidSubscriptionPlan } from '../modules/stripe.js';
import mongoose from '../model/mongoose.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import config from '../config.js';
import { planTransitionUpdate } from '../modules/tenant_limits.js';

const terminalStatuses = ['canceled', 'incomplete_expired'];
const entitledStatuses = ['active', 'trialing', 'past_due'];
const subscriptionStatuses = [...entitledStatuses, ...terminalStatuses, 'unpaid', 'paused', 'incomplete'];

export async function listBillingObjects(resource, params) {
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
	if (tenant && !matchesOwner(subscription?.metadata, { _id: tenant.owner, host_id: tenant.host_id })) return false;
	const items = subscription?.items;
	if (!settings.stripe.freePriceId || items?.has_more || items?.data?.length !== 1 || items.data[0]?.quantity !== 1) return false;
	const price = items.data[0].price;
	return price?.id === settings.stripe.freePriceId && isFreePrice(price, settings.stripe.currency);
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
			listBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all', expand: ['data.discounts.source.coupon'] }),
			listBillingObjects(stripe.subscriptionSchedules, { customer: customerId }),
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
		const sessions = await listBillingObjects(stripe.checkout.sessions, { customer: billing.customer_id, status: 'open', expand: ['data.line_items'] });
		for (const session of sessions) {
			if (!ownsCheckout(session, { _id: tenant.owner, host_id: tenant.host_id, stripe_customer_id: billing.customer_id })) continue;
			if (paidSubscriptionPlan(session.line_items, options.config?.stripe)) await stripe.checkout.sessions.expire(session.id);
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
	const portals = await listBillingObjects(stripe.billingPortal.configurations, { active: true });
	const regional = portals.filter(p => p.metadata?.application === 'streamient' && p.metadata.currency);
	// Legacy installations can keep their configured portal until the regional catalog is set up.
	const candidates = regional.length ? regional.filter(p => p.metadata.currency === config.stripe.currency) : portals.filter(p => config.stripe.portalConfigId ? p.id === config.stripe.portalConfigId : p.is_default);
	const portal = candidates.length === 1 ? candidates[0] : candidates.find(p => p.id === config.stripe.portalConfigId);
	return { enabled: portal?.active === true && portal?.features?.subscription_cancel?.enabled === true, configuration: portal?.id };
}

export const BILLING_SUBSCRIPTION_URL = `${config.appUrl.replace(/\/$/, '')}/settings/subscription`;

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

// A lost create response leaves only the original request to identify the expired session.
export async function retireExpiredCheckout(user, stripe, { attempt = user.stripe_checkout_attempt, history, eventId, userModel = User } = {}) {
	const params = attempt?.params;
	if (!attempt?.key || attempt.session_id || !Number.isSafeInteger(params?.expires_at) || params.expires_at > Date.now() / 1000) return false;
	if (!ownsCheckout(params, user) || params.metadata.host_id !== user.host_id || params.line_items?.length !== 1 || !params.line_items[0]?.price || params.line_items[0].quantity !== 1) return false;
	history ??= await listBillingObjects(stripe.checkout.sessions, { customer: user.stripe_customer_id });
	if (history.some(item => !item.id || stripeId(item.customer) !== user.stripe_customer_id || (item.mode === 'subscription' && item.status === 'open'))) return false;
	const matches = history.filter(item => item.mode === 'subscription' && item.expires_at === params.expires_at);
	if (matches.length !== 1 || (eventId && matches[0].id !== eventId)) return false;
	const expired = item => ownsCheckout(item, user) && item.metadata.host_id === user.host_id && item.expires_at === params.expires_at && item.status === 'expired' && item.payment_status === 'unpaid' && !item.subscription && !item.payment_intent;
	if (!expired(matches[0])) return false;
	const checkout = await stripe.checkout.sessions.retrieve(matches[0].id, { expand: ['line_items'] });
	if (checkout?.id !== matches[0].id || !expired(checkout)) return false;
	const items = checkout.line_items;
	if (items?.has_more !== false || items.data?.length !== 1 || items.data[0]?.quantity !== 1 || stripeId(items.data[0].price) !== params.line_items[0].price) return false;
	const filter = { _id: user._id, host_id: user.host_id, stripe_customer_id: user.stripe_customer_id, 'stripe_checkout_attempt.key': attempt.key, 'stripe_checkout_attempt.session_id': null };
	const result = await userModel.updateOne(filter, { $unset: { stripe_checkout_attempt: '' } });
	return Boolean(result.matchedCount);
}

export function hasManagedSubscription(user) {
	return Boolean(user?.stripe_customer_id && user.stripe_subscription_id && !terminalStatuses.includes(user.subscription_status));
}

export function resolvePlanFromSubscription(subscription) {
	return entitledStatuses.includes(subscription?.status) ? paidSubscriptionPlan(subscription.items) || 'free' : 'free';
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
		await checkFreePrice(stripe, candidate.params.items[0].price);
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
			if (previous?.active && isFreePrice(previous)) throw new Error('Stripe tracking subscription mismatch');
			const subscriptions = await listBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all' });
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
		_id: userId, lifetime_order: null,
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
				// Legacy Team trials only have these dates in the Stripe status fields.
				hosted_trial: { $ifNull: ['$hosted_trial', { $cond: [
					{ $eq: ['$trial_source', 'no_card'] },
					{ plan: 'team', ends_at: '$trial_ends_at' },
					'$$REMOVE',
				] }] },
				stripe_checkout_attempt: '$$REMOVE',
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
	const plan = resolvePlanFromSubscription(subscription);
	if (!subscription?.id || !['active', 'trialing'].includes(subscription.status) || plan === 'free') return null;
	const user = await userModel.findOneAndUpdate(
		buildCheckoutApplyFilter(userId, subscription, stripeCustomerId),
		buildCheckoutApplyUpdate(subscription, stripeCustomerId),
		{ returnDocument: 'after', updatePipeline: true, ...(session ? { session } : {}) },
	).select('+stripe_customer_id +stripe_free_subscription_id +stripe_subscription_event_at').lean();
	if (!user?.host_id) return null;
	// A delayed Checkout return must not overwrite a newer plan change on the same subscription.
	if (user.stripe_subscription_event_at != null) return user;
	await publishTenantPlan(user.host_id, plan, { owner: user._id, tenantModel, session });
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

export function buildCheckoutSessionParams(user, customerId, priceId) {
	const metadata = { streamient_user_id: String(user._id), host_id: user.host_id };
	return {
		customer: customerId,
		mode: 'subscription',
		payment_method_collection: 'always',
		line_items: [{ price: priceId, quantity: 1 }],
		success_url: `${config.appUrl.replace(/\/$/, '')}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
		cancel_url: BILLING_SUBSCRIPTION_URL,
		metadata,
		subscription_data: { metadata },
		adaptive_pricing: { enabled: false },
		integration_identifier: 'streamient_cloud_qnswyjre',
	};
}

export function buildPortalSessionParams(user, configuration = config.stripe.portalConfigId) {
	return {
		customer: user.stripe_customer_id,
		return_url: BILLING_SUBSCRIPTION_URL,
		...(configuration && { configuration }),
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
		stripe_subscription_id: subscriptionId, lifetime_order: null,
		...(customerId && { stripe_customer_id: customerId }),
		$or: [
			ordered,
			{ stripe_subscription_event_at: { $exists: false } },
		],
	};
}

/**
 * Apply a subscription or invoice update only when it is newer than the
 * last event recorded for that subscription. Returns the updated user, or null
 * when the event is stale and was ignored.
 */
export async function applySubscriptionUpdatedEvent(subscription, eventCreated, options = {}) {
	const userModel = options.userModel || User;
	const filter = buildSubscriptionEventFilter(subscription.id, eventCreated, false, stripeId(subscription.customer));
	// A delayed invoice failure must never restore access after cancellation.
	if (options.paymentFailed) filter.subscription_status = { $in: entitledStatuses };
	return userModel.findOneAndUpdate(
		filter,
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
 * Write the tenant's plan for a subscription publication. Kept as the shared
 * publication root so the User/Tenant pair stays one atomic unit for both the
 * webhook event path and the Checkout apply path.
 */
async function publishTenantPlan(hostId, plan, { owner, tenantModel = Tenant, session } = {}) {
	const result = await tenantModel.updateOne({ host_id: hostId, owner }, planTransitionUpdate(plan), { updatePipeline: true, ...(session ? { session } : {}) });
	if (!result.matchedCount) throw new Error('Billing owner is unavailable');
}

/**
 * Apply a subscription or invoice event to the owner's user and the
 * tenant's plan in one atomic unit. Callers pass a transaction `session` so the
 * conditional User write and the Tenant plan write cannot interleave with a
 * concurrent newer event; external Stripe calls run outside the transaction.
 */
export async function applySubscriptionPlanEvent(subscription, eventCreated, { terminal = false, paymentFailed = false, userModel = User, tenantModel = Tenant, session } = {}) {
	// The portal can move the same Stripe subscription onto the $0 price.
	if (!subscription?.id || !subscriptionStatuses.includes(subscription.status) || (terminal && !terminalStatuses.includes(subscription.status))) return null;
	const tracking = !terminal && isDeletionTrackingSubscription(subscription);
	if (paymentFailed && (subscription.status !== 'past_due' || tracking)) return null;
	if (!terminal && !tracking && !paidSubscriptionPlan(subscription.items)) return null;
	const user = terminal || tracking
		? await applySubscriptionDeletedEvent(subscription, eventCreated, { userModel, session, tracking })
		: await applySubscriptionUpdatedEvent(subscription, eventCreated, { userModel, session, paymentFailed });
	if (user?.host_id) {
		const plan = terminal || tracking ? 'free' : resolvePlanFromSubscription(subscription);
		if (plan !== 'free' && user.stripe_free_subscription_id === subscription.id) {
			await userModel.updateOne({ _id: user._id, stripe_free_subscription_id: subscription.id }, { $unset: { stripe_free_subscription_id: '' } }, { session });
		}
		await publishTenantPlan(user.host_id, plan, { owner: user._id, tenantModel, session });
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
	for (const sub of subscriptions) {
		if (sub === paid || isOwnedTracking(sub, user)) continue;
		if (!matchesOwner(sub.metadata, user)) throw billingConflict();
		if (!terminalStatuses.includes(sub.status)) {
			if (!paid && paidSubscriptionPlan(sub.items)) throw billingConflict('You have an existing subscription. Refresh billing or contact support.');
			throw billingConflict();
		}
		const price = sub.items?.data?.[0]?.price;
		if (stripeId(sub.customer) !== user.stripe_customer_id || sub.items?.has_more || sub.items?.data?.length !== 1 || !price) throw billingConflict();
		const linkedLegacy = sub.metadata?.host_id && (sub.metadata.streamient_user_id || sub.metadata.kumbukum_user_id);
		if (!paidSubscriptionPlan(sub.items) && !(product && stripeId(price.product) === product) && !linkedLegacy) throw billingConflict();
	}
}

export async function createCheckoutSession(user, options = {}) {
	if (user.lifetime_order) throw billingConflict('Lifetime billing is already in progress or active.');
	if (user.stripe_subscription_id && !terminalStatuses.includes(user.subscription_status)) throw billingConflict('Manage your existing subscription in the billing portal.');
	const userModel = options.userModel || User;
	const release = userModel === User ? await acquireTenantWork(options.tenant?.host_id || user.host_id) : null;
	try {
		const stripe = options.stripe || getStripe();
		const price = await checkoutPrice(stripe, options.plan, options.interval ?? 'month');
		const customerId = await ensureStripeCustomerForAccountHolder(user, options.tenant, { stripe, userModel });
		for (let retry = 0; retry < 2; retry++) {
			const subscriptions = await listBillingObjects(stripe.subscriptions, { customer: customerId, status: 'all' });
			checkBillingHistory(subscriptions, user, stripeId(price.product));
			const sessions = await listBillingObjects(stripe.checkout.sessions, { customer: customerId, status: 'open' });
			if (sessions.some(item => item.mode === 'payment' && item.metadata?.lifetime_order)) throw billingConflict('Lifetime checkout is pending.');
			const open = sessions.filter((session) => ownsCheckout(session, user));
			if (open.length > 1) throw billingConflict('Multiple open checkout sessions require billing support.');
			const now = Math.floor(Date.now() / 1000);
			const candidate = { key: randomUUID(), session_id: open[0]?.id, params: { ...buildCheckoutSessionParams(user, customerId, price.id), expires_at: now + 3600 } };
			// Concurrent requests must use the same reservation and exact Stripe parameters.
			const fields = { stripe_checkout_attempt: { $ifNull: ['$stripe_checkout_attempt', { $literal: candidate }] } };
			const reserved = await userModel.findOneAndUpdate({ _id: user._id, stripe_customer_id: customerId, lifetime_order: null, $or: [{ stripe_subscription_id: null }, { subscription_status: { $in: terminalStatuses } }] }, [{ $set: fields }], { new: true, updatePipeline: true }).select('+stripe_checkout_attempt').lean();
			if (!reserved) throw billingConflict('Billing changed. Refresh your subscription settings.');
			const attempt = reserved.stripe_checkout_attempt;
			const filter = { _id: user._id, 'stripe_checkout_attempt.key': attempt.key };
			let sessionId = attempt.session_id || open[0]?.id;
			if (!sessionId && attempt.params.expires_at > now + 1800) {
				if (!ownsCheckout(attempt.params, user) || attempt.params.line_items.length !== 1 || attempt.params.line_items[0]?.quantity !== 1) throw billingConflict();
				if (attempt.params.line_items[0].price !== price.id) throw billingConflict('Another checkout is starting. Please try again.');
				const created = await stripe.checkout.sessions.create(attempt.params, { idempotencyKey: attempt.key });
				sessionId = created.id;
				await userModel.updateOne(filter, { $set: { 'stripe_checkout_attempt.session_id': sessionId } });
			}
			if (sessionId) {
				const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
				if (!ownsCheckout(session, user)) throw billingConflict();
				if (session.status === 'open' && session.url) {
					if (!paidSubscriptionPlan(session.line_items)) throw billingConflict();
					if (session.line_items.data[0].price.id === price.id) return session.url;
					// One payable session per workspace, even when the owner changes plan or interval.
					const expired = await stripe.checkout.sessions.expire(session.id, {}, { idempotencyKey: 'expire-' + session.id });
					if (expired.status !== 'expired') throw billingConflict();
				} else if (session.status !== 'expired') {
					const subscription = session.subscription && await stripe.subscriptions.retrieve(stripeId(session.subscription));
					if (session.status !== 'complete' || !terminalStatuses.includes(subscription?.status)) throw billingConflict('Checkout is already complete. Refresh your subscription settings.');
				}
			} else {
				if (!await retireExpiredCheckout(user, stripe, { attempt, userModel })) throw billingConflict('Awaiting checkout verification.');
				continue;
			}
			// Retire only this attempt.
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
		const subscriptions = await listBillingObjects(stripe.subscriptions, { customer: user.stripe_customer_id, status: 'all' });
		const paid = subscriptions.find((subscription) => subscription.id === user.stripe_subscription_id);
		// The portal exposes the whole customer. Never open it for a different product.
		if (!paid || terminalStatuses.includes(paid.status) || stripeId(paid.customer) !== user.stripe_customer_id || !matchesOwner(paid.metadata, user) || !subscriptionStatuses.includes(paid.status) || !paidSubscriptionPlan(paid.items)) throw billingConflict();
		checkBillingHistory(subscriptions, user, stripeId(paid.items.data[0].price.product), paid);
		return (await stripe.billingPortal.sessions.create(buildPortalSessionParams(user, options.configuration))).url;
	} finally { if (release) await release(); }
}

// The browser return and Stripe webhook can arrive in either order.
export async function fulfillCheckoutSession(user, session, stripe) {
	if (!ownsCheckout(session, user) || session.status !== 'complete' || !['paid', 'no_payment_required'].includes(session.payment_status) || !session.subscription) return;
	const subscriptionId = stripeId(session.subscription);
	const subscription = await stripe.subscriptions.retrieve(subscriptionId);
	if (subscription.id !== subscriptionId || stripeId(subscription.customer) !== user.stripe_customer_id || !matchesOwner(subscription.metadata, user)) return;
	const applied = await applySubscriptionToUser(user._id, subscription, user.stripe_customer_id, { owner: user });
	if (applied) await cancelFreeSubscriptionForUser(user._id, { stripe, owner: applied });
}

export async function handleWebhook(rawBody, sig) {
	const stripe = getStripe();
	const event = stripe.webhooks.constructEvent(rawBody, sig, config.stripe.webhookSecret);
	const object = event.data.object;
	if ((event.type.startsWith('checkout.session.') && object.mode === 'payment') || /^(charge|refund)\./.test(event.type)) {
		const { reconcileLifetime } = await import('./lifetime_service.js');
		return reconcileLifetime(event, stripe);
	}
	const customerId = stripeId(object.customer);
	const checkout = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired'].includes(event.type);
	const subscriptionId = stripeId(object.object === 'subscription' ? object.id : (object.parent?.subscription_details?.subscription || object.subscription));
	if (!customerId || (!checkout && !subscriptionId)) return;
	if (event.type === 'customer.subscription.deleted' && terminalStatuses.includes(object.status) && isDeletionTrackingSubscription(object)) {
		await User.updateOne({ stripe_customer_id: customerId, stripe_free_subscription_id: subscriptionId }, { $unset: { stripe_free_subscription_id: '' } });
		return;
	}
	const user = await User.findOne({ stripe_customer_id: customerId, ...(!checkout && { stripe_subscription_id: subscriptionId }) }).select('host_id +stripe_customer_id +stripe_checkout_attempt').lean();
	if (!user?.host_id || !matchesOwner(object.metadata, user)) return;
	let release;
	try { release = await acquireTenantWork(user.host_id); } catch (error) { if (error.code === 'account_unavailable') return; throw error; }
	try {
		if (event.type === 'checkout.session.expired') {
			if (!ownsCheckout(object, user) || !object.id || object.status !== 'expired') return;
			if (user.stripe_checkout_attempt && !user.stripe_checkout_attempt.session_id) return await retireExpiredCheckout(user, stripe, { eventId: object.id });
			await User.updateOne({ _id: user._id, stripe_customer_id: customerId, 'stripe_checkout_attempt.session_id': object.id }, { $unset: { stripe_checkout_attempt: '' } });
			return;
		}
		if (checkout) return await fulfillCheckoutSession(user, object, stripe);
		const invoice = event.type === 'invoice.paid' || event.type === 'invoice.payment_failed';
		if (!invoice && !['customer.subscription.updated', 'customer.subscription.deleted', 'customer.subscription.paused', 'customer.subscription.resumed'].includes(event.type)) return;
		const subscription = invoice ? await stripe.subscriptions.retrieve(subscriptionId) : object;
		if (subscription.id !== subscriptionId || stripeId(subscription.customer) !== customerId || !matchesOwner(subscription.metadata, user)) return;
		if (event.type === 'invoice.paid' && !['active', 'trialing'].includes(subscription.status)) return;
		const paymentFailed = event.type === 'invoice.payment_failed';
		const terminal = event.type === 'customer.subscription.deleted';
		const applied = await runSubscriptionEventTransaction((session) => applySubscriptionPlanEvent(subscription, event.created, { terminal, paymentFailed, session }));
		if (terminal && applied?.host_id) await ensureFreeSubscriptionForAccountHolder(applied, null, { stripe });
	} finally { await release(); }
}

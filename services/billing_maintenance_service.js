import config from '../config.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import { getStripe, isMonthlyPrice, introEnd, standardPrice } from '../modules/stripe.js';
import { createLogger } from '../modules/logger.js';
import { ensureStripeCustomerForAccountHolder, ensureFreeSubscriptionForAccountHolder, isDeletionTrackingSubscription, matchesOwner } from './billing_service.js';

const log = createLogger('billing-maintenance');
const week = 7 * 86400;

export async function restoreFreeTracking(user, tenant, stripe) {
	if (!user.is_active || !user.is_verified || user.verification_expires_at || (user.stripe_subscription_id && !['canceled', 'incomplete_expired'].includes(user.subscription_status)) || user.stripe_free_subscription_id) return;
	if (tenant.plan !== 'free' || String(tenant.owner) !== String(user._id) || tenant.host_id !== user.host_id || !tenant.is_active || tenant.deletion?.requested_at) return;
	const customer = await ensureStripeCustomerForAccountHolder(user, tenant, { stripe });
	const account = await stripe.customers.retrieve(customer);
	if (account.deleted || (account.metadata?.host_id || customer) !== tenant.host_id || (account.metadata?.streamient_user_id && account.metadata.streamient_user_id !== String(user._id))) return;
	const subscriptions = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
	if (subscriptions.has_more || subscriptions.data.some(sub => !['canceled', 'incomplete_expired'].includes(sub.status) && (sub.status !== 'active' || !isDeletionTrackingSubscription(sub, tenant)))) return;
	const id = await ensureFreeSubscriptionForAccountHolder(user, tenant, { stripe });
	if (id && user.subscription_status === 'active') {
		await User.updateOne({ _id: user._id, stripe_customer_id: customer, stripe_free_subscription_id: id, stripe_subscription_id: null, subscription_status: 'active' }, { $set: { subscription_status: 'incomplete' } });
	}
}

// Stripe bills the replacement monthly price at the next renewal. Never prorate the last introductory month.
export async function renewIntroPrice(subscription, stripe, now) {
	const item = subscription.items?.data?.[0];
	if (!subscription.customer || !subscription.id || subscription.status !== 'active' || subscription.cancel_at_period_end || subscription.cancel_at || subscription.schedule || subscription.pending_update || subscription.pause_collection) return;
	if (subscription.items?.has_more || subscription.items?.data?.length !== 1 || item.quantity !== 1 || !isMonthlyPrice(item.price) || item.price.id !== config.stripe.proPriceId || item.price.unit_amount !== 4900) return;
	const renewal = item.current_period_end || subscription.current_period_end;
	if (!(renewal > now && renewal <= now + week)) return;
	// Legacy Checkout put ownership on the session only. Match both stored Stripe IDs before using local dates.
	const userId = subscription.metadata?.streamient_user_id || subscription.metadata?.kumbukum_user_id;
	const owner = await User.findOne({ ...(userId && { _id: userId }), stripe_customer_id: subscription.customer, stripe_subscription_id: subscription.id, subscription_status: 'active' }).select('host_id +stripe_intro_ends_at').lean();
	if (!owner?.host_id || !matchesOwner(subscription.metadata, owner)) return;
	const anniversary = owner.stripe_intro_ends_at || Number(subscription.metadata?.streamient_intro_end) || introEnd(subscription.start_date);
	if (!(renewal >= anniversary) || !await Tenant.exists({ host_id: owner.host_id, owner: owner._id, plan: 'pro', is_active: true, 'deletion.requested_at': null })) return;
	const price = await standardPrice(stripe, item.price.product);
	await stripe.subscriptions.update(subscription.id, { items: [{ id: item.id, price: price.id, quantity: 1 }], proration_behavior: 'none' }, { idempotencyKey: 'streamient-renew-' + subscription.id + '-' + renewal });
}

export async function maintainBilling() {
	if (!config.isHosted || !config.stripe.secretKey) return;
	const stripe = getStripe();
	const now = Math.floor(Date.now() / 1000);
	if (config.stripe.proPriceId) {
		// A returning subscriber may have started the offer on a previous subscription.
		for await (const sub of stripe.subscriptions.list({ price: config.stripe.proPriceId, status: 'active', current_period_end: { gt: now, lte: now + week }, limit: 100 })) {
			try { await renewIntroPrice(sub, stripe, now); }
			catch (err) { log.error({ subscription: sub.id, error: err.message }, 'Unlimited renewal failed'); }
		}
	}
	if (!config.stripe.freePriceId) return;
	const owners = User.find({ is_verified: true, is_active: true, $or: [{ stripe_subscription_id: null }, { subscription_status: { $in: ['canceled', 'incomplete_expired'] } }], stripe_free_subscription_id: null }).select('host_id name email is_active is_verified verification_expires_at subscription_status +stripe_customer_id +stripe_subscription_id').lean().cursor();
	for await (const user of owners) {
		try {
			const tenant = await Tenant.findOne({ owner: user._id, host_id: user.host_id, plan: 'free', is_active: true, 'deletion.requested_at': null }).lean();
			if (tenant) await restoreFreeTracking(user, tenant, stripe);
		} catch (err) { log.error({ host_id: user.host_id, error: err.message }, 'Free subscription recovery failed'); }
	}
}

import config from '../config.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import { getStripe } from '../modules/stripe.js';
import { createLogger } from '../modules/logger.js';
import { ensureStripeCustomerForAccountHolder, ensureFreeSubscriptionForAccountHolder, isDeletionTrackingSubscription } from './billing_service.js';

const log = createLogger('billing-maintenance');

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

export async function maintainBilling() {
	if (!config.isHosted || !config.stripe.secretKey || !config.stripe.freePriceId) return;
	const stripe = getStripe();
	const owners = User.find({ is_verified: true, is_active: true, $or: [{ stripe_subscription_id: null }, { subscription_status: { $in: ['canceled', 'incomplete_expired'] } }], stripe_free_subscription_id: null }).select('host_id name email is_active is_verified verification_expires_at subscription_status +stripe_customer_id +stripe_subscription_id').lean().cursor();
	for await (const user of owners) {
		try {
			const tenant = await Tenant.findOne({ owner: user._id, host_id: user.host_id, plan: 'free', is_active: true, 'deletion.requested_at': null }).lean();
			if (tenant) await restoreFreeTracking(user, tenant, stripe);
		} catch (err) { log.error({ host_id: user.host_id, error: err.message }, 'Free subscription recovery failed'); }
	}
}

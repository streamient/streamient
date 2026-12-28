import Stripe from 'stripe';
import config from '../config.js';

let stripe;

function recurringPrice(price, currency, interval) {
	return price?.id && price.type === 'recurring' && price.currency === currency && price.billing_scheme === 'per_unit' && !price.transform_quantity && price.recurring?.interval === interval && price.recurring.interval_count === 1 && price.recurring.usage_type === 'licensed';
}

export function isFreePrice(price, currency = config.stripe.currency) {
	return recurringPrice(price, currency, 'month') && price.unit_amount === 0;
}

export async function checkFreePrice(client, id) {
	const price = await client.prices.retrieve(id);
	if (price?.id !== id || price.active !== true || !isFreePrice(price)) throw new Error('Invalid Streamient Free price configuration');
}

function lookupKey(plan, interval, currency) {
	return `streamient_${plan}_${interval}_${currency}`;
}

function paidPlan(price, settings) {
	const { currency, freePriceId, proPriceId } = settings;
	const interval = price?.recurring?.interval;
	if (!price?.id || price.id === freePriceId || !['month', 'year'].includes(interval)) return;
	// The former Unlimited price remains valid for existing subscriptions only.
	if (price.id === proPriceId) return recurringPrice(price, 'usd', 'month') && price.unit_amount === 4900 ? 'team' : undefined;
	if (price.lookup_key === 'streamient_unlimited_monthly') return recurringPrice(price, 'usd', 'month') && price.unit_amount > 0 ? 'team' : undefined;
	if (price.active !== true || !recurringPrice(price, currency, interval)) return;
	return ['pro', 'team'].find(plan => price.lookup_key === lookupKey(plan, interval, currency) && price.unit_amount === config.plans[plan][interval] * 100);
}

export function paidSubscriptionPlan(items, settings = config.stripe) {
	if (items?.has_more || items?.data?.length !== 1 || items.data[0]?.quantity !== 1) return;
	return paidPlan(items.data[0].price, settings);
}

export async function checkoutPrice(client, plan, interval) {
	const { currency, proPriceId } = config.stripe;
	if (!['pro', 'team'].includes(plan) || !['month', 'year'].includes(interval) || !['usd', 'eur'].includes(currency)) throw new Error('Invalid Streamient plan, interval or currency');
	const key = lookupKey(plan, interval, currency);
	const { data: [price] } = await client.prices.list({ active: true, lookup_keys: [key], limit: 1 });
	if (!price || price.id === proPriceId || price.lookup_key !== key || paidPlan(price, config.stripe) !== plan) throw new Error('Invalid Streamient paid price configuration');
	return price;
}

export function getStripe() {
    if (!stripe) {
        if (!config.stripe.secretKey) {
            throw new Error('STRIPE_SECRET_KEY not configured');
        }
        stripe = new Stripe(config.stripe.secretKey);
    }
    return stripe;
}

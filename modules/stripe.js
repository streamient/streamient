import Stripe from 'stripe';
import config from '../config.js';

let stripe;

const standardKey = 'streamient_unlimited_monthly';

export function introEnd(start) {
	const anniversary = new Date(start * 1000);
	const month = anniversary.getUTCMonth();
	anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 3);
	if (anniversary.getUTCMonth() !== month) anniversary.setUTCDate(0);
	return anniversary.getTime() / 1000;
}

export function isStandardPrice(price) {
	return price?.lookup_key === standardKey && isMonthlyPrice(price) && price.unit_amount > 0;
}

export async function standardPrice(stripe, product) {
	const { data: [price] } = await stripe.prices.list({ active: true, lookup_keys: [standardKey], limit: 1 });
	if (!product || !isStandardPrice(price) || price.product !== product || price.id === config.stripe.proPriceId) throw new Error('Set the Streamient standard monthly price lookup key before renewal');
	return price;
}

export function isMonthlyPrice(price) {
	return price?.currency === 'usd' && price.recurring?.interval === 'month' && price.recurring.interval_count === 1 && price.recurring.usage_type === 'licensed' && price.billing_scheme === 'per_unit';
}

export async function checkCloudPrice(client, id, cents) {
	const price = await client.prices.retrieve(id);
	if (!price.active || !isMonthlyPrice(price) || price.unit_amount !== cents) throw new Error('Invalid Streamient monthly price configuration');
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

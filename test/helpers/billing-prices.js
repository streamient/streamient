import config from '../../config.js';

export function price(id, unit_amount, interval = 'month', currency = config.stripe.currency) {
	return { id, unit_amount, active: true, currency, type: 'recurring', billing_scheme: 'per_unit', recurring: { interval, interval_count: 1, usage_type: 'licensed' } };
}

export function monthlyPrices(unit_amount) {
	return { retrieve: async id => price(id, unit_amount) };
}

export function catalogPrice(plan = 'pro', interval = 'month', currency = config.stripe.currency) {
	const cents = (plan === 'pro' ? 1500 : 4500) * (interval === 'month' ? 1 : 10);
	const lookup_key = `streamient_${plan}_${interval}_${currency}`;
	return { ...price('price_' + lookup_key, cents, interval, currency), lookup_key, product: plan };
}

export function items(price = catalogPrice()) {
	return { data: [{ price, quantity: 1 }], has_more: false };
}

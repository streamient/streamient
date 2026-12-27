export function monthlyPrices(unit_amount) {
	return { retrieve: async id => ({ id, unit_amount, active: true, currency: 'usd', billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } }) };
}

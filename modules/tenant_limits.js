import config from '../config.js';

export const TENANT_PLANS = ['free', 'pro'];

export const TENANT_LIMIT_FIELDS = [
	'limit_projects',
	'limit_users',
	'limit_ai_workflows_per_day',
];

const PLAN_LIMIT_KEYS = {
	limit_projects: 'projects',
	limit_users: 'users',
};

export function normalizeTenantLimit(value, field) {
	if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
		throw new Error(`${field} must be a whole number greater than or equal to 0`);
	}
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0) {
		throw new Error(`${field} must be a whole number greater than or equal to 0`);
	}
	return number;
}

export function resolvePlanTenantLimits(plan = 'free') {
	const normalizedPlan = TENANT_PLANS.includes(plan) ? plan : 'free';
	const resourceLimits = config.planLimits?.[normalizedPlan] || config.planLimits?.free || {};
	const aiLimit = config.plans?.[normalizedPlan]?.aiDaily ?? 0;
	return Object.fromEntries(TENANT_LIMIT_FIELDS.map((field) => [
		field,
		normalizeTenantLimit(field === 'limit_ai_workflows_per_day' ? aiLimit : (resourceLimits[PLAN_LIMIT_KEYS[field]] ?? 0), field),
	]));
}

export function normalizeTenantLimits(input = {}, fallback = null) {
	const normalized = {};
	for (const field of TENANT_LIMIT_FIELDS) {
		const hasValue = Object.prototype.hasOwnProperty.call(input, field);
		normalized[field] = normalizeTenantLimit(hasValue ? input[field] : fallback?.[field], field);
	}
	return normalized;
}

export function resolveStoredTenantLimits(tenant = {}) {
	return normalizeTenantLimits(tenant, resolvePlanTenantLimits(tenant.plan || 'free'));
}

// Snapshot Free overrides on the first upgrade. An explicit zero otherwise looks like a paid default on cancellation.
export function planTransitionUpdate(plan) {
	const free = resolvePlanTenantLimits('free');
	const paid = resolvePlanTenantLimits('pro');
	const changes = { plan };
	const upgrading = plan === 'pro';
	const wasPaid = { $eq: ['$plan', 'pro'] };
	const previous = {};
	for (const field of TENANT_LIMIT_FIELDS) {
		const current = '$' + field;
		previous[field] = { $ifNull: [current, free[field]] };
		const restored = { $ifNull: ['$billing_free_limits.' + field, free[field]] };
		const changed = upgrading ? { $cond: [{ $eq: [previous[field], free[field]] }, paid[field], current] } : { $cond: [{ $eq: [current, paid[field]] }, restored, current] };
		changes[field] = { $cond: [wasPaid, upgrading ? current : changed, upgrading ? changed : current] };
	}
	changes.billing_free_limits = upgrading ? { $cond: [wasPaid, '$billing_free_limits', previous] } : '$$REMOVE';
	return [{ $set: changes }];
}

export function isTenantLimitReached(limit, count) {
	return Boolean(limit) && Number(count || 0) >= limit;
}

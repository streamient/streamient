import config from '../config.js';

export const TENANT_PLANS = ['free', 'pro', 'team'];

export const TENANT_LIMIT_OVERRIDES = {
	limit_projects: 'project_limit_override',
	limit_users: 'user_limit_override',
	limit_ai_workflows_per_day: 'ai_limit_override',
};
export const TENANT_LIMIT_FIELDS = Object.keys(TENANT_LIMIT_OVERRIDES);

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

// A custom value can equal the next plan's default. Record its origin before changing plans.
export function planTransitionUpdate(plan, { fromUnlimited = false } = {}) {
	if (!TENANT_PLANS.includes(plan)) throw new Error('Invalid plan');
	const free = resolvePlanTenantLimits('free');
	const pro = resolvePlanTenantLimits('pro');
	const team = resolvePlanTenantLimits('team');
	const next = { free, pro, team }[plan];
	const changes = { plan, billing_free_limits: '$$REMOVE' };
	const wasFree = { $eq: [{ $ifNull: ['$plan', 'free'] }, 'free'] };
	for (const [field, flag] of Object.entries(TENANT_LIMIT_OVERRIDES)) {
		const priorDefault = fromUnlimited ? 0 : { $cond: [wasFree, free[field], { $cond: [{ $eq: ['$plan', 'team'] }, team[field], pro[field]] }] };
		const current = { $ifNull: ['$' + field, priorDefault] };
		// Old Free snapshots can confirm an override, but must never restore an obsolete value.
		const saved = { $ifNull: ['$billing_free_limits.' + field, free[field]] };
		const legacyOverride = { $and: [{ $ne: [saved, free[field]] }, { $eq: [saved, current] }] };
		changes[flag] = { $or: [{ $ne: [current, priorDefault] }, { $ifNull: ['$' + flag, legacyOverride] }] };
		changes[field] = { $cond: [changes[flag], current, next[field]] };
	}
	return [{ $set: changes }];
}

export function isTenantLimitReached(limit, count) {
	return Boolean(limit) && Number(count || 0) >= limit;
}

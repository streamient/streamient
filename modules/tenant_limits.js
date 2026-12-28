import config from '../config.js';

export const TENANT_PLANS = ['free', 'pro', 'team'];

export const TENANT_LIMIT_OVERRIDES = {
	limit_projects: 'project_limit_override',
	limit_users: 'user_limit_override',
	limit_ai_workflows_per_day: 'ai_limit_override',
};
export const TENANT_LIMIT_FIELDS = Object.keys(TENANT_LIMIT_OVERRIDES);

export const LEGACY_FIVE_MEMBER_FREE_LIMITS = { limit_projects: 1, limit_users: 5, limit_ai_workflows_per_day: 25 };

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

export function resolvePlanTenantLimits(plan = 'free', isHosted = config.isHosted) {
	const normalizedPlan = TENANT_PLANS.includes(plan) ? plan : 'free';
	const resourceLimits = config.planLimits?.[normalizedPlan] || config.planLimits?.free || {};
	const aiLimit = config.plans?.[normalizedPlan]?.aiDaily ?? 0;
	return normalizeTenantLimits({
		limit_projects: resourceLimits.projects ?? 0,
		limit_users: normalizedPlan === 'free' && !isHosted ? 0 : (resourceLimits.users ?? 0),
		limit_ai_workflows_per_day: aiLimit,
	});
}

export function normalizeTenantLimits(input = {}, fallback = null) {
	const normalized = {};
	for (const field of TENANT_LIMIT_FIELDS) {
		const hasValue = Object.prototype.hasOwnProperty.call(input, field);
		normalized[field] = normalizeTenantLimit(hasValue ? input[field] : fallback?.[field], field);
	}
	return normalized;
}

export function resolveStoredTenantLimits(tenant = {}, isHosted = config.isHosted) {
	const plan = tenant.plan || 'free';
	const defaults = resolvePlanTenantLimits(plan, isHosted);
	const limits = normalizeTenantLimits(tenant, defaults);
	// The one-time five-member migration already handled the older tuple.
	if (isHosted && plan === 'free' && !tenant.user_limit_override && limits.limit_users === 0) limits.limit_users = defaults.limit_users;
	return limits;
}

export function hasLegacyMemberLimitOverride(tenant) {
	const saved = tenant.billing_free_limits?.limit_users;
	// Before the one-member default, a stored one on Free was a custom value.
	return tenant.user_limit_override == null && (
		((tenant.plan || 'free') === 'free' && tenant.limit_users === 1)
		|| (saved > 0 && saved === tenant.limit_users)
	);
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
	if (plan !== 'free') {
		changes.health_paid_since = { $cond: [wasFree, '$$NOW', '$health_paid_since'] };
		changes.health_initial_done = { $cond: [wasFree, '$$REMOVE', '$health_initial_done'] };
	}
	for (const [field, flag] of Object.entries(TENANT_LIMIT_OVERRIDES)) {
		const priorDefault = fromUnlimited ? 0 : { $cond: [wasFree, free[field], { $cond: [{ $eq: ['$plan', 'team'] }, team[field], pro[field]] }] };
		const current = { $ifNull: ['$' + field, priorDefault] };
		// Old Free snapshots can confirm an override, but must never restore an obsolete value.
		const oldFreeMembers = field === 'limit_users';
		const snapshotDefault = oldFreeMembers ? 0 : free[field];
		const saved = { $ifNull: ['$billing_free_limits.' + field, snapshotDefault] };
		let legacyOverride = { $and: [{ $ne: [saved, snapshotDefault] }, { $eq: [saved, current] }] };
		let custom = { $ne: [current, priorDefault] };
		if (oldFreeMembers && !fromUnlimited) {
			const oldDefault = { $and: [wasFree, { $in: [current, [0, config.planLimits.free.users]] }] };
			custom = { $and: [custom, { $not: [oldDefault] }] };
			legacyOverride = { $or: [legacyOverride, { $and: [wasFree, { $eq: ['$' + field, 1] }] }] };
		}
		changes[flag] = { $or: [custom, { $ifNull: ['$' + flag, legacyOverride] }] };
		changes[field] = { $cond: [changes[flag], current, next[field]] };
	}
	return [{ $set: changes }];
}

export function isTenantLimitReached(limit, count) {
	return Boolean(limit) && Number(count || 0) >= limit;
}

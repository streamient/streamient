import config from '../config.js';
import { getSetting } from './system_settings_service.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import { TENANT_LIMIT_OVERRIDES, TENANT_PLANS, isTenantLimitReached, resolvePlanTenantLimits, resolveStoredTenantLimits } from '../modules/tenant_limits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BILLING_USER_FIELDS = '+stripe_customer_id +stripe_subscription_id subscription_status trial_source trial_ends_at host_id tenant email name is_verified verification_expires_at';

export function pickBillingUser(currentUser, tenantOwnerUser) {
	return tenantOwnerUser || currentUser || null;
}

export async function getBillingUserForHost(host_id, currentUserId = null) {
	const tenant = await Tenant.findOne({ host_id }).select('owner').lean();
	const [currentUser, tenantOwnerUser] = await Promise.all([
		currentUserId ? User.findById(currentUserId).select(BILLING_USER_FIELDS) : null,
		tenant?.owner ? User.findById(tenant.owner).select(BILLING_USER_FIELDS) : null,
	]);

	return pickBillingUser(currentUser, tenantOwnerUser);
}

export function hasProductAccess(user, now = new Date()) {
	if (!user) return false;
	const status = user.subscription_status || 'incomplete';
	if (status === 'active') return true;
	if (status !== 'trialing') return false;
	if (user.trial_source !== 'no_card') return true;
	if (!user.trial_ends_at) return true;
	return new Date(user.trial_ends_at).getTime() > now.getTime();
}

export function getTrialDaysRemaining(user, now = new Date()) {
	if (!user?.trial_ends_at) return null;
	const diff = new Date(user.trial_ends_at).getTime() - now.getTime();
	if (!Number.isFinite(diff)) return null;
	return Math.max(0, Math.ceil(diff / DAY_MS));
}

export function formatTrialEndsIn(user, now = new Date()) {
	const days = getTrialDaysRemaining(user, now);
	if (days === null) return 'Trial';
	if (days === 0) return 'Trial ends today';
	return `Trial ends in ${days} day${days === 1 ? '' : 's'}`;
}

export function isPaidPlan(plan) {
	return plan === 'pro' || plan === 'team';
}

export function checkoutSelection({ plan, interval = 'month' } = {}) {
	if (isPaidPlan(plan) && ['month', 'year'].includes(interval)) return { plan, interval };
}

export async function canChoosePro({ host_id, owner }) {
	const [projects, members] = await Promise.all([
		Project.countDocuments({ host_id, is_active: true }),
		TenantMember.countDocuments({ host_id, user: { $ne: owner } }),
	]);
	return projects <= config.planLimits.pro.projects && 1 + members <= config.planLimits.pro.users;
}

export function hasTeamFeatureAccess(user, plan, isHosted, now = new Date()) {
	return !isHosted || plan === 'team' || (plan === 'free' && user?.subscription_status === 'trialing' && hasProductAccess(user, now));
}

export function hasProFeatureAccess(user, plan, isHosted, now = new Date()) {
	return plan === 'pro' || hasTeamFeatureAccess(user, plan, isHosted, now);
}

// Trials temporarily lift plan defaults, without changing the owner's stored overrides.
export function accountLimits(tenant, billingUser) {
	const limits = resolveStoredTenantLimits(tenant || {});
	if (tenant?.plan === 'free' && billingUser?.subscription_status === 'trialing' && hasProductAccess(billingUser)) {
		const team = resolvePlanTenantLimits('team');
		for (const [field, value] of Object.entries(resolvePlanTenantLimits('free'))) {
			if (tenant[TENANT_LIMIT_OVERRIDES[field]]) continue;
			if (limits[field] === value) limits[field] = team[field];
		}
	}
	return limits;
}

export async function paidAiLimits() {
	const saved = await getSetting('billing.ai_daily_limits');
	return { pro: saved?.pro ?? config.plans.pro.aiDaily, team: saved?.team ?? config.plans.team.aiDaily };
}

export function hostedPlanLimits(defaults) {
	const limits = Object.fromEntries(TENANT_PLANS.map(key => [key, resolvePlanTenantLimits(key)]));
	for (const plan of ['pro', 'team']) limits[plan].limit_ai_workflows_per_day = defaults[plan];
	return limits;
}

// The flag preserves explicit overrides even if they equal a previous or future plan default.
export async function aiLimitFields(plan, value) {
	const base = config.plans[plan].aiDaily;
	const current = isPaidPlan(plan) ? (await paidAiLimits())[plan] : base;
	const override = value !== current;
	return { limit_ai_workflows_per_day: override ? value : base, ai_limit_override: override };
}

export async function workspaceAiDailyLimit(tenant, billingUser, defaults) {
	const plan = tenant.plan || 'free';
	const limit = resolveStoredTenantLimits(tenant).limit_ai_workflows_per_day;
	if (tenant.ai_limit_override || limit !== config.plans[plan]?.aiDaily) return limit;
	const effective = hasTeamFeatureAccess(billingUser, plan, true) ? 'team' : plan;
	if (!isPaidPlan(effective)) return limit;
	return (defaults || await paidAiLimits())[effective];
}

const UNLIMITED = { projects: 0, users: 0 };

/** Stored tenant limits are authoritative for hosted accounts. Self-hosted is unlimited. */
export function effectiveResourceLimits(tenant, isHosted, billingUser) {
	if (!isHosted) return UNLIMITED;
	const stored = accountLimits(tenant, billingUser);
	return {
		projects: stored.limit_projects,
		users: stored.limit_users,
	};
}

/** True when `count` is at/over a non-zero limit (0 = unlimited). */
export const isAtLimit = isTenantLimitReached;

/** Call inside the same transaction as creation; the tenant write serializes quota decisions. */
export async function requireResourceQuota(host_id, resource, session) {
	if (!session || !['projects', 'users'].includes(resource)) throw new Error('A transaction and valid resource are required for quota checks');
	const tenant = await Tenant.findOneAndUpdate({ host_id, is_active: true }, { $inc: { __v: 1 } }, { session, new: true }).lean();
	if (!tenant) throw new Error('Tenant not found');
	const billingUser = tenant.plan === 'free' && tenant.owner && resource === 'projects' ? await User.findById(tenant.owner).select('subscription_status trial_source trial_ends_at').session(session).read('primary').lean() : null;
	const limit = effectiveResourceLimits(tenant, true, billingUser)[resource];
	if (!limit) return;
	const count = resource === 'projects'
		? await Project.countDocuments({ host_id, is_active: true }).session(session).read('primary')
		: 1 + await TenantMember.countDocuments({ host_id, user: { $ne: tenant.owner } }).session(session).read('primary');
	if (isAtLimit(limit, count)) {
		const label = resource === 'projects' ? 'Project' : 'User';
		throw Object.assign(new Error(`${label} limit reached. This account allows ${limit} ${label.toLowerCase()}${limit === 1 ? '' : 's'}.`), { status: 403, code: 'ACCOUNT_LIMIT', limit: resource });
	}
}

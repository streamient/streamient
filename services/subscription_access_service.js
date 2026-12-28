import config from '../config.js';
import { getSetting } from './system_settings_service.js';
import { Project } from '../model/project.js';
import { LifetimePilot, lifetimePilotId } from '../model/lifetime_pilot.js';
import { TenantMember } from '../model/tenant_member.js';
import { User } from '../model/user.js';
import mongoose from '../model/mongoose.js';
import { Tenant } from '../modules/tenancy.js';
import { TENANT_LIMIT_OVERRIDES, TENANT_PLANS, hasLegacyMemberLimitOverride, isTenantLimitReached, resolvePlanTenantLimits, resolveStoredTenantLimits } from '../modules/tenant_limits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const TRIAL_ACCESS_FIELDS = 'subscription_status trial_source trial_ends_at hosted_trial';
const BILLING_USER_FIELDS = `+lifetime_order +stripe_customer_id +stripe_subscription_id ${TRIAL_ACCESS_FIELDS} trial_locked_at host_id tenant email name is_verified is_active verification_expires_at`;

export function pickBillingUser(currentUser, tenantOwnerUser) {
	return tenantOwnerUser || currentUser || null;
}

export async function getBillingUserForHost(host_id, currentUserId = null) {
	const tenant = await Tenant.findOne({ host_id }).select('owner').lean();
	const [currentUser, tenantOwnerUser] = await Promise.all([
		currentUserId ? User.findById(currentUserId).select(BILLING_USER_FIELDS) : null,
		tenant?.owner ? User.findById(tenant.owner).select(currentUserId ? BILLING_USER_FIELDS : BILLING_USER_FIELDS + ' +stripe_checkout_attempt') : null,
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

export async function canChoosePro({ host_id, owner }, session) {
	const projects = Project.countDocuments({ host_id, is_active: true });
	const [projectCount, memberCount] = session
		? [await projects.session(session).read('primary'), await countWorkspaceMembers(host_id, owner, session)]
		: await Promise.all([projects, countWorkspaceMembers(host_id, owner)]);
	return projectCount <= config.planLimits.pro.projects && memberCount <= config.planLimits.pro.users;
}

export async function countWorkspaceMembers(host_id, owner, session) {
	// The owner already occupies a seat even when their legacy membership row is missing.
	const members = TenantMember.countDocuments({ host_id, user: { $ne: owner } });
	return 1 + (session ? await members.session(session).read('primary') : await members);
}

export function buildHostedTrialFields(now = new Date()) {
	return {
		subscription_status: 'trialing',
		trial_source: 'no_card',
		trial_ends_at: new Date(now.getTime() + 7 * DAY_MS),
	};
}

const unusedTrial = {
	subscription_status: { $in: ['incomplete', null] },
	stripe_subscription_id: null,
	trial_ends_at: null,
	trial_locked_at: null,
	trial_source: { $ne: 'no_card' },
	hosted_trial: null,
};

export function canStartHostedTrial(user) {
	return !user?.lifetime_order && user?.is_active && user.is_verified && !user.verification_expires_at
		&& (!user.subscription_status || user.subscription_status === 'incomplete')
		&& !user.stripe_subscription_id && !user.trial_ends_at && !user.trial_locked_at
		&& user.trial_source !== 'no_card' && !user.hosted_trial;
}

export async function startHostedTrial({ host_id, owner, selection, isHosted }, session) {
	const choice = checkoutSelection(selection || undefined);
	if (!isHosted || !choice) return 'unavailable';
	if (!session) return mongoose.connection.transaction(tx => startHostedTrial({ host_id, owner, selection: choice, isHosted }, tx));

	// Project and member creation write the same tenant before checking quotas.
	const tenant = await Tenant.findOneAndUpdate({ host_id, owner, plan: 'free', is_active: true, 'deletion.requested_at': null }, { $inc: { __v: 1 } }, { session, returnDocument: 'after' }).select('owner +lifetime_order').lean();
	if (!tenant || tenant.lifetime_order) return 'unavailable';
	if (choice.plan === 'pro' && !await canChoosePro({ host_id, owner }, session)) return 'oversized';

	const trial = buildHostedTrialFields();
	const result = await User.updateOne({ _id: owner, host_id, is_verified: true, is_active: true, verification_expires_at: null, ...unusedTrial }, {
		$set: {
			...trial,
			hosted_trial: { ...choice, ends_at: trial.trial_ends_at },
			trial_reminder_3d_sent_at: null,
			trial_reminder_24h_sent_at: null,
		},
	}, { session });
	return result.matchedCount ? 'started' : 'unavailable';
}

export function effectiveHostedPlan(user, plan, now = new Date()) {
	if (plan !== 'free' || user?.subscription_status !== 'trialing' || !hasProductAccess(user, now)) return plan;
	return user.trial_source === 'no_card' && user.hosted_trial?.plan === 'pro' ? 'pro' : 'team';
}

export function hasTeamFeatureAccess(user, plan, isHosted, now = new Date()) {
	return !isHosted || effectiveHostedPlan(user, plan, now) === 'team';
}

export function hasProFeatureAccess(user, plan, isHosted, now = new Date()) {
	return !isHosted || isPaidPlan(effectiveHostedPlan(user, plan, now));
}

// Trials temporarily lift plan defaults, without changing the owner's stored overrides.
export function accountLimits(tenant, billingUser) {
	const limits = resolveStoredTenantLimits(tenant || {}, true);
	const plan = tenant?.plan || 'free';
	const effective = effectiveHostedPlan(billingUser, plan);
	if (tenant && effective !== plan) {
		const trial = resolvePlanTenantLimits(effective);
		for (const [field, value] of Object.entries(resolvePlanTenantLimits('free', true))) {
			if (tenant[TENANT_LIMIT_OVERRIDES[field]] || (field === 'limit_users' && hasLegacyMemberLimitOverride(tenant))) continue;
			if (limits[field] === value) limits[field] = trial[field];
		}
	}
	return limits;
}

export async function paidAiLimits() {
	const saved = await getSetting('billing.ai_daily_limits');
	return { pro: saved?.pro ?? config.plans.pro.aiDaily, team: saved?.team ?? config.plans.team.aiDaily };
}

export function hostedPlanLimits(defaults, isHosted = true) {
	const limits = Object.fromEntries(TENANT_PLANS.map(key => [key, resolvePlanTenantLimits(key, isHosted)]));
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
	const effective = effectiveHostedPlan(billingUser, plan);
	if (!isPaidPlan(effective)) return limit;
	return (defaults || await paidAiLimits())[effective];
}

const UNLIMITED = { projects: 0, users: 0 };

/** Resolve plan defaults and workspace overrides. Self-hosted resource limits are unlimited. */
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
	const tenant = await Tenant.findOneAndUpdate({ host_id, is_active: true }, { $inc: { __v: 1 } }, { session, new: true, projection: 'owner plan limit_projects limit_users limit_ai_workflows_per_day project_limit_override user_limit_override ai_limit_override +billing_free_limits lifetime_state +lifetime_order' }).lean();
	if (!tenant) throw new Error('Tenant not found');
	const billingUser = (tenant.plan || 'free') === 'free' && tenant.owner ? await User.findById(tenant.owner).select(TRIAL_ACCESS_FIELDS).session(session).read('primary').lean() : null;
	let limit = effectiveResourceLimits(tenant, true, billingUser)[resource];
	if (tenant.lifetime_state === 'pending') {
		const match = { id: tenant.lifetime_order, host_id, owner: String(tenant.owner), state: 'pending' };
		const ledger = await LifetimePilot.findOne({ _id: lifetimePilotId(), orders: { $elemMatch: match } }, { 'orders.$': 1 }).session(session).read('primary').lean();
		const reserved = ledger?.orders[0]?.limits?.['limit_' + resource];
		if (!Number.isSafeInteger(reserved) || reserved <= 0) throw new Error('Cannot verify pending lifetime limits');
		limit = limit ? Math.min(limit, reserved) : reserved;
	}
	if (!limit) return;
	const count = resource === 'projects'
		? await Project.countDocuments({ host_id, is_active: true }).session(session).read('primary')
		: await countWorkspaceMembers(host_id, tenant.owner, session);
	if (isAtLimit(limit, count)) {
		const label = resource === 'projects' ? 'Project' : 'User';
		throw Object.assign(new Error(`${label} limit reached. This account allows ${limit} ${label.toLowerCase()}${limit === 1 ? '' : 's'}.`), { status: 403, code: 'ACCOUNT_LIMIT', limit: resource });
	}
}

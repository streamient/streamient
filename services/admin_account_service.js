import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { aiLimitFields, isPaidPlan, paidAiLimits, workspaceAiDailyLimit } from './subscription_access_service.js';
import { User } from '../model/user.js';
import { TenantMember, TEAM_MEMBER_ROLE_RANK } from '../model/tenant_member.js';
import { Project } from '../model/project.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Tenant } from '../modules/tenancy.js';
import { TENANT_LIMIT_FIELDS, TENANT_LIMIT_OVERRIDES, TENANT_PLANS, hasLegacyMemberLimitOverride, normalizeTenantLimit, resolvePlanTenantLimits, resolveStoredTenantLimits } from '../modules/tenant_limits.js';

export class AdminAccountError extends Error {
	constructor(message, status = 400, code = 'ADMIN_ACCOUNT_INVALID') {
		super(message);
		this.name = 'AdminAccountError';
		this.status = status;
		this.code = code;
	}
}

function normalizeRequiredName(value, field) {
	const normalized = typeof value === 'string' ? value.trim() : '';
	if (!normalized) throw new AdminAccountError(`${field} is required`);
	return normalized;
}

function normalizeOwnerEmail(value) {
	const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
		throw new AdminAccountError('owner_email must be a valid email address');
	}
	return normalized;
}

function formatUser(user) {
	if (!user || typeof user !== 'object') return null;
	return {
		_id: user._id?.toString() || '',
		name: user.name || '',
		email: user.email || '',
		is_active: user.is_active !== false,
		last_login: user.last_login || null,
		createdAt: user.createdAt || null,
	};
}

function formatMember(member) {
	if (!member?.user) return null;
	return {
		_id: member._id?.toString() || null,
		role: member.role || 'member',
		joined_at: member.joined_at || member.createdAt || null,
		user: formatUser(member.user),
	};
}

function sortMembers(a, b) {
	const roleDiff = (TEAM_MEMBER_ROLE_RANK[b.role] || 0) - (TEAM_MEMBER_ROLE_RANK[a.role] || 0);
	if (roleDiff) return roleDiff;
	return (a.user?.name || '').localeCompare(b.user?.name || '');
}

export function formatAdminAccount(tenant, counts = {}, isHosted) {
	return {
		_id: tenant._id?.toString() || '',
		host_id: tenant.host_id || '',
		name: tenant.name || '',
		deletion: tenant.deletion?.requested_at ? { requested_at: tenant.deletion.requested_at, stage: tenant.deletion.stage, error: tenant.deletion.error || '', job_id: tenant.deletion.job_id } : null,
		is_active: tenant.is_active !== false,
		plan: tenant.plan || 'free',
		...(tenant.lifetime_state && { lifetime_state: tenant.lifetime_state }),
		...resolveStoredTenantLimits(tenant, isHosted),
		owner: formatUser(tenant.owner),
		memberCount: counts.memberCount ?? 0,
		projectCount: counts.projectCount ?? 0,
		itemCount: counts.itemCount ?? 0,
		createdAt: tenant.createdAt || null,
		updatedAt: tenant.updatedAt || null,
	};
}

async function countAccountItems(hostId) {
	const filter = { host_id: hostId, in_trash: { $ne: true } };
	const counts = await Promise.all([
		Note.countDocuments(filter),
		Memory.countDocuments(filter),
		Url.countDocuments(filter),
	]);
	return counts.reduce((sum, count) => sum + count, 0);
}

export async function listAdminAccounts({ status = 'active', page = 1, limit = 50, isHosted } = {}) {
	const normalizedPage = Math.max(1, Number.parseInt(page, 10) || 1);
	const normalizedStatus = status === 'inactive' ? 'inactive' : 'active';
	const filter = normalizedStatus === 'inactive' ? { is_active: false } : { is_active: { $ne: false } };
	const [tenants, total] = await Promise.all([
		Tenant.find(filter)
			.select('deletion host_id name owner is_active plan lifetime_state limit_projects limit_users limit_ai_workflows_per_day user_limit_override ai_limit_override createdAt updatedAt +billing_free_limits')
			.populate('owner', 'name email is_active last_login createdAt')
			.sort({ createdAt: -1 })
			.skip((normalizedPage - 1) * limit)
			.limit(limit)
			.lean(),
		Tenant.countDocuments(filter),
	]);

	const defaults = tenants.some(t => isPaidPlan(t.plan)) ? await paidAiLimits() : null;
	const accounts = await Promise.all(tenants.map(async (tenant) => {
		const [projectCount, itemCount, memberCount] = await Promise.all([
			Project.countDocuments({ host_id: tenant.host_id, is_active: { $ne: false } }),
			countAccountItems(tenant.host_id),
			TenantMember.countDocuments({ tenant: tenant._id }),
		]);
		const account = formatAdminAccount(tenant, { projectCount, itemCount, memberCount }, isHosted);
		account.limit_ai_workflows_per_day = await workspaceAiDailyLimit(tenant, null, defaults);
		return account;
	}));

	return {
		accounts,
		total,
		page: normalizedPage,
		pages: Math.ceil(total / limit),
		status: normalizedStatus,
	};
}

export async function getAdminAccount(tenantId, isHosted) {
	if (!mongoose.isValidObjectId(tenantId)) return null;
	const tenant = await Tenant.findById(tenantId)
		.select('deletion host_id name owner is_active plan lifetime_state limit_projects limit_users limit_ai_workflows_per_day user_limit_override ai_limit_override createdAt updatedAt +billing_free_limits')
		.populate('owner', 'name email is_active last_login createdAt')
		.lean();
	if (!tenant) return null;

	const [projectCount, itemCount, memberships] = await Promise.all([
		Project.countDocuments({ host_id: tenant.host_id, is_active: { $ne: false } }),
		countAccountItems(tenant.host_id),
		TenantMember.find({ tenant: tenant._id })
			.populate('user', 'name email is_active last_login createdAt')
			.sort({ createdAt: 1 })
			.lean(),
	]);

	const members = memberships.map(formatMember).filter(Boolean);
	const ownerId = tenant.owner?._id?.toString();
	if (ownerId && !members.some((member) => member.user?._id === ownerId)) {
		members.push({
			_id: null,
			role: 'owner',
			joined_at: tenant.createdAt || null,
			user: formatUser(tenant.owner),
		});
	}

	return {
		...formatAdminAccount(tenant, { projectCount, itemCount, memberCount: members.length }, isHosted),
		limit_ai_workflows_per_day: await workspaceAiDailyLimit(tenant),
		members: members.sort(sortMembers),
	};
}

export async function updateAdminAccount(tenantId, input = {}, options = {}) {
	const isHosted = options.isHosted ?? config.isHosted;
	if (!mongoose.isValidObjectId(tenantId)) return null;
	const tenant = await Tenant.findById(tenantId).select('owner deletion lifetime_state plan limit_projects limit_users limit_ai_workflows_per_day project_limit_override user_limit_override ai_limit_override +billing_free_limits').lean();
	if (!tenant) return null;
	if (tenant.deletion?.requested_at) throw new AdminAccountError('Account deletion is in progress', 409, 'account_deletion_locked');

	const tenantUpdate = {};
	const ownerUpdate = {};
	if (input.name !== undefined) tenantUpdate.name = normalizeRequiredName(input.name, 'name');
	if (input.owner_name !== undefined) ownerUpdate.name = normalizeRequiredName(input.owner_name, 'owner_name');
	if (input.owner_email !== undefined) ownerUpdate.email = normalizeOwnerEmail(input.owner_email);
	if (input.is_active !== undefined) {
		if (typeof input.is_active !== 'boolean') throw new AdminAccountError('is_active must be a boolean');
		tenantUpdate.is_active = input.is_active;
	}
	if (input.plan !== undefined) {
		if (!TENANT_PLANS.includes(input.plan)) throw new AdminAccountError('Invalid plan');
		tenantUpdate.plan = input.plan;
	}
	for (const field of TENANT_LIMIT_FIELDS) {
		if (input[field] === undefined) continue;
		try {
			tenantUpdate[field] = normalizeTenantLimit(input[field], field);
		} catch (err) {
			throw new AdminAccountError(err.message);
		}
	}

	const plan = tenantUpdate.plan || tenant.plan || 'free';
	const update = { ...tenantUpdate };
	const filter = { _id: tenantId, 'deletion.requested_at': null };
	if (tenantUpdate.plan) filter.plan = tenant.plan ?? null;
	if (isPaidPlan(tenantUpdate.plan) && (tenant.plan ?? 'free') === 'free') {
		update.$currentDate = { health_paid_since: true };
		update.$unset = { health_initial_done: '' };
	}
	const defaults = resolvePlanTenantLimits(plan, isHosted);
	const previous = resolvePlanTenantLimits(tenant.plan, isHosted);
	const stored = resolveStoredTenantLimits(tenant, isHosted);
	const planChanged = plan !== (tenant.plan || 'free');
	for (const [field, flag] of Object.entries(TENANT_LIMIT_OVERRIDES)) {
		// A full account update can repeat a custom limit that matches the plan default.
		const unchanged = update[field] === undefined || (tenant[field] !== undefined && update[field] === stored[field]);
		if (unchanged && tenant[flag]) continue;
		const legacyMemberOverride = isHosted && field === 'limit_users' && hasLegacyMemberLimitOverride(tenant);
		if (planChanged && unchanged && tenant[field] !== undefined && (stored[field] !== previous[field] || legacyMemberOverride)) {
			update[flag] = true;
			continue;
		}
		if (isHosted && planChanged && unchanged) {
			tenantUpdate[field] = update[field] = defaults[field];
			update[flag] = false;
			continue;
		}
		if (update[field] === undefined) continue;
		if (unchanged && field !== 'limit_ai_workflows_per_day') {
			// The displayed hosted Free default can differ from the stored legacy zero.
			if (field === 'limit_users' && update[field] !== tenant[field]) update[flag] = false;
			continue;
		}
		if (field === 'limit_ai_workflows_per_day') Object.assign(update, await aiLimitFields(plan, update[field]));
		else update[flag] = update[field] !== defaults[field];
		if (tenant.billing_free_limits?.[field] !== undefined) (update.$unset ??= {})['billing_free_limits.' + field] = '';
	}
	const billingEdit = input.plan !== undefined || TENANT_LIMIT_FIELDS.some(field => input[field] !== undefined);
	if (billingEdit && !tenant.lifetime_state && (isHosted || config.isHosted)) filter.lifetime_state = null;
	if (tenant.lifetime_state && billingEdit) {
		if (planChanged || TENANT_LIMIT_FIELDS.some(field => input[field] !== undefined && tenantUpdate[field] !== stored[field])) throw new AdminAccountError('Lifetime billing controls this plan and its limits.', 409, 'lifetime_locked');
		for (const field of ['plan', ...TENANT_LIMIT_FIELDS, ...Object.values(TENANT_LIMIT_OVERRIDES), '$unset']) delete update[field];
	}
	const ownerId = tenant.owner?.toString();
	if (Object.keys(ownerUpdate).length && !ownerId) {
		throw new AdminAccountError('Account owner not found', 409, 'ACCOUNT_OWNER_MISSING');
	}
	if (ownerUpdate.email) {
		const duplicate = await User.findOne({ email: ownerUpdate.email, _id: { $ne: ownerId } }).select('_id').lean();
		if (duplicate) throw new AdminAccountError('Owner email is already registered', 409, 'ACCOUNT_EMAIL_EXISTS');
	}

	const transaction = options.transaction || ((callback) => mongoose.connection.transaction(callback));
	try {
		await transaction(async (session) => {
			if (Object.keys(update).length) {
				const updated = await Tenant.findOneAndUpdate(filter, update, { session, runValidators: true });
				if (!updated && billingEdit) throw new AdminAccountError('Account changed while it was being updated. Reload and retry.', 409, 'ACCOUNT_CHANGED');
				if (!updated) throw new AdminAccountError('Account deletion is in progress', 409, 'account_deletion_locked');
			}
			if (Object.keys(ownerUpdate).length) {
				await User.findByIdAndUpdate(ownerId, ownerUpdate, { session, runValidators: true });
			}
		});
	} catch (err) {
		if (err?.code === 11000 && (err?.keyPattern?.email || err?.keyValue?.email)) {
			throw new AdminAccountError('Owner email is already registered', 409, 'ACCOUNT_EMAIL_EXISTS');
		}
		throw err;
	}

	const loadAccount = options.getAccount || getAdminAccount;
	const account = await loadAccount(tenantId, isHosted);
	if (!account) return null;
	if (update.ai_limit_override === false && isPaidPlan(plan)) {
		tenantUpdate.limit_ai_workflows_per_day = (await paidAiLimits())[plan];
	}
	return { ...account, ...tenantUpdate, owner: account.owner ? { ...account.owner, ...ownerUpdate } : account.owner };
}

import config from '../config.js';
import { requireResourceQuota } from './subscription_access_service.js';
import { disconnectMemberSockets } from '../modules/socket.js';
import mongoose from '../model/mongoose.js';
import { User } from '../model/user.js';
import { queryForSave } from '../model/mongoose.js';
import { TeamInvite } from '../model/team_invite.js';
import { TenantMember, TEAM_MEMBER_ROLE_RANK } from '../model/tenant_member.js';
import { Tenant } from '../modules/tenancy.js';
import { sendTeamMemberAddedEmail, sendWelcomeEmail } from './email_service.js';
import * as audit from './audit_service.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('team');

export function canManageTeam(role) {
	return role === 'owner' || role === 'admin';
}

export function canManageMembership(actorRole, targetRole, nextRole = null) {
	if (!canManageTeam(actorRole)) return false;
	if (targetRole === 'owner') return actorRole === 'owner';
	if (nextRole === 'owner') return false;
	if (actorRole === 'owner') return true;
	return targetRole === 'member';
}

function formatTeamMember(member) {
	return {
		_id: member._id.toString(),
		role: member.role,
		joined_at: member.joined_at,
		user: member.user
			? {
				_id: member.user._id.toString(),
				name: member.user.name,
				email: member.user.email,
				last_login: member.user.last_login,
				createdAt: member.user.createdAt,
			}
			: null,
	};
}

export async function listTeamMembers(host_id) {
	const members = await TenantMember.find({ host_id })
		.populate('user', 'name email last_login createdAt')
		.sort({ createdAt: 1 })
		.lean();

	return members.map(formatTeamMember).sort(sortTeamMembers);
}

/**
 * Count users on a tenant. The owner is represented as a TenantMember (role
 * `owner`), but that membership row is created lazily, so treat the count as at
 * least 1 to be safe.
 */
export async function countMembers(host_id) {
	const count = await TenantMember.countDocuments({ host_id });
	return Math.max(count, 1);
}

export async function createTeamMember(userId, host_id, data, ctx = {}, { isHosted = config.isHosted } = {}) {
	const tenant = await Tenant.findOne({ host_id, is_active: true });
	if (!tenant) throw new Error('Tenant not found');

	const email = String(data.email || '').trim().toLowerCase();
	if (!email) throw new Error('Email is required');

	const existingUser = await User.findOne({ email }).lean();
	let user = existingUser;
	let newUser;
	if (existingUser) {
		if (existingUser.verification_expires_at) throw new Error('This user must confirm their email address before joining a team');
		const existingMembership = await TenantMember.findOne({ tenant: tenant._id, user: existingUser._id }).lean();
		if (existingMembership) throw new Error('User is already a member of this account');
	} else {
		const name = typeof data.name === 'string' ? data.name.trim() : '';
		if (!name) throw new Error('Name is required for new users');

		const password = typeof data.password === 'string' ? data.password : '';
		if (password.length < 8) throw new Error('Password must be at least 8 characters for new users');

		newUser = {
			email,
			password,
			name,
			is_verified: true,
			is_active: true,
		};
	}

	const membership = await mongoose.connection.transaction(async (session) => {
		if (isHosted) await requireResourceQuota(host_id, 'users', session);
		if (newUser) user = (await User.create([newUser], { session }))[0];
		// Conflict with orphan cleanup before linking an existing user to another account.
		const current = await User.updateOne({ _id: user._id, is_active: true, verification_expires_at: null }, { $inc: { __v: 1 } }, { session });
		if (!current.matchedCount) throw new Error('User is no longer available');
		const [member] = await TenantMember.create([{
			tenant: tenant._id, user: user._id, host_id, role: 'member', invited_by: userId, joined_at: new Date(),
		}], { session });
		await TeamInvite.deleteMany({ tenant: tenant._id, email, accepted_at: null }, { session });
		return member;
	});

	if (data.send_welcome_email === true) {
		if (existingUser) {
			sendTeamMemberAddedEmail(user.email, user.name, tenant.name).catch((err) =>
				log.warn({ err, email: user.email, tenant: tenant.name }, 'Existing team member notification failed'),
			);
		} else {
			sendWelcomeEmail(user.email, user.name).catch((err) =>
				log.warn({ err, email: user.email }, 'Team member welcome email failed'),
			);
		}
	}

	audit.log({
		action: 'create',
		resource: 'team_member',
		resource_id: membership._id.toString(),
		user_id: userId,
		host_id,
		details: { member_email: email, role: membership.role, created_directly: !existingUser, existing_user_linked: Boolean(existingUser), welcome_email_requested: data.send_welcome_email === true },
		...ctx,
	});

	return formatTeamMember({
		_id: membership._id,
		role: membership.role,
		joined_at: membership.joined_at,
		user,
	});
}

export async function updateTeamMemberRole(host_id, membershipId, actor, nextRole, ctx = {}) {
	const membership = await queryForSave(TenantMember.findOne({ _id: membershipId, host_id }).populate('user', 'name email'));
	if (!membership) throw new Error('Member not found');
	if (!membership.user) throw new Error('Member user no longer exists');
	if (!['admin', 'member'].includes(nextRole)) throw new Error('Invalid role');
	if (!canManageMembership(actor.role, membership.role, nextRole)) throw new Error('You do not have permission to change this role');
	if (String(membership.user._id) === String(actor.userId)) throw new Error('You cannot change your own role here');

	const beforeRole = membership.role;
	membership.role = nextRole;
	await membership.save();

	audit.log({
		action: 'update',
		resource: 'team_member',
		resource_id: membership._id.toString(),
		user_id: actor.userId,
		host_id,
		details: { before_role: beforeRole, after_role: nextRole, member_email: membership.user.email },
		...ctx,
	});

	return membership;
}

export async function removeTeamMember(host_id, membershipId, actor, ctx = {}) {
	const membership = await TenantMember.findOne({ _id: membershipId, host_id }).populate('user', 'name email');
	if (!membership) throw new Error('Member not found');
	if (!canManageMembership(actor.role, membership.role)) throw new Error('You do not have permission to remove this member');
	if (membership.role === 'owner') throw new Error('The account owner cannot be removed');
	if (membership.user && String(membership.user._id) === String(actor.userId)) throw new Error('You cannot remove yourself here');

	const result = await TenantMember.deleteOne({ _id: membership._id, host_id, role: membership.role });
	if (!result.deletedCount) throw new Error('Member changed or was removed. Please try again.');
	if (membership.user) await disconnectMemberSockets(host_id, String(membership.user._id));

	audit.log({
		action: 'delete',
		resource: 'team_member',
		resource_id: membership._id.toString(),
		user_id: actor.userId,
		host_id,
		details: { member_email: membership.user?.email || null, role: membership.role, missing_user: !membership.user },
		...ctx,
	});

	return membership;
}

export function sortTeamMembers(a, b) {
	return (TEAM_MEMBER_ROLE_RANK[b.role] || 0) - (TEAM_MEMBER_ROLE_RANK[a.role] || 0);
}

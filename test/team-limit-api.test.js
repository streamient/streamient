import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import config from '../config.js';
import { AuditLog } from '../model/audit_log.js';
import { TeamInvite } from '../model/team_invite.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import { TenantMember } from '../model/tenant_member.js';

async function createServer() {
	const { default: apiRoutes } = await import(`../routes/api.js?team_limit_test=${Date.now()}_${Math.random()}`);
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		req.session = {
			userId: '507f1f77bcf86cd799439011',
			tenantId: '507f1f77bcf86cd799439012',
			host_id: 'host-1',
		};
		req.isHosted = config.isHosted;
		next();
	});
	app.use('/api/v1', apiRoutes);
	return app.listen(0);
}

async function request(server, method, path, body) {
	const { port } = server.address();
	return fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined,
	});
}

describe('stored account team user limit', () => {
	const originalAppUrl = config.appUrl;
	const originalIsHosted = config.isHosted;
	const originalUserFindById = User.findById;
	const originalUserFindByIdAndUpdate = User.findByIdAndUpdate;
	const originalTenantFindOne = Tenant.findOne;
	const originalUserFindOne = User.findOne;
	const originalTenantMemberFind = TenantMember.find;
	const originalTenantMemberFindOne = TenantMember.findOne;
	const originalTenantMemberFindOneAndUpdate = TenantMember.findOneAndUpdate;
	const originalTenantMemberCreate = TenantMember.create;
	const originalTenantMemberCount = TenantMember.countDocuments;
	const originalTeamInviteDeleteMany = TeamInvite.deleteMany;
	const originalAuditCreate = AuditLog.create;
	let tenant;
	let memberCount;
	let members;

	beforeEach(() => {
		config.appUrl = 'https://app.streamient.com';
		config.isHosted = true;
		memberCount = 5;
		members = [];
		tenant = {
			_id: { toString: () => '507f1f77bcf86cd799439012' },
			host_id: 'host-1',
			name: 'Test Account',
			is_active: true,
			plan: 'free',
			limit_projects: 1,
			limit_users: 0,
			owner: '507f1f77bcf86cd799439011',
		};

		User.findById = () => {
			const owner = {
				_id: { toString: () => '507f1f77bcf86cd799439011' },
				tenant: tenant._id,
				host_id: tenant.host_id,
				subscription_status: 'incomplete',
				trial_source: null,
				trial_ends_at: null,
			};
			return { select() { return this; }, session() { return this; }, read() { return this; }, lean: async () => owner, then: resolve => resolve(owner) };
		};
		TenantMember.find = () => ({
			populate() { return this; },
			sort() { return { lean: async () => members }; },
			lean: async () => [{ _id: { toString: () => 'membership-1' }, role: 'owner', tenant }],
		});
		User.findByIdAndUpdate = async () => null;
		User.findOne = () => ({ lean: async () => ({ _id: { toString: () => 'existing-user' }, email: 'new@example.com', name: 'Existing User' }) });
		TenantMember.findOne = () => ({ lean: async () => null });
		TenantMember.findOneAndUpdate = async (filter) => filter._id ? { role: 'owner' } : null;
		TenantMember.create = async ([payload]) => ([{
			_id: { toString: () => 'membership-2' },
			role: payload.role,
			joined_at: payload.joined_at,
			user: payload.user,
		}]);
		TenantMember.countDocuments = async () => memberCount;
		Tenant.findOne = (filter) => {
			if (filter?.is_active === true) return tenant;
			return {
				select: () => ({ lean: async () => tenant }),
			};
		};
		const findOneAndUpdate = Tenant.findOneAndUpdate;
		mock.method(Tenant, 'findOneAndUpdate', function (filter, update, options) {
			if (options?.session) return { lean: async () => tenant };
			return findOneAndUpdate.call(this, filter, update, options);
		});
		TeamInvite.deleteMany = async () => ({ deletedCount: 0 });
		AuditLog.create = async (payload) => payload;
	});

	afterEach(() => {
		mock.restoreAll();
		config.appUrl = originalAppUrl;
		config.isHosted = originalIsHosted;
		User.findById = originalUserFindById;
		User.findByIdAndUpdate = originalUserFindByIdAndUpdate;
		User.findOne = originalUserFindOne;
		Tenant.findOne = originalTenantFindOne;
		TenantMember.find = originalTenantMemberFind;
		TenantMember.findOne = originalTenantMemberFindOne;
		TenantMember.findOneAndUpdate = originalTenantMemberFindOneAndUpdate;
		TenantMember.create = originalTenantMemberCreate;
		TenantMember.countDocuments = originalTenantMemberCount;
		TeamInvite.deleteMany = originalTeamInviteDeleteMany;
		AuditLog.create = originalAuditCreate;
	});

	it('allows adding a user when an explicit override sets the limit to zero', async () => {
		tenant.user_limit_override = true;
		const server = await createServer();
		try {
			const res = await request(server, 'POST', '/team/members', {
				name: 'New User', email: 'new@example.com', password: 'password123',
			});
			const json = await res.json();
			assert.equal(res.status, 201);
			assert.equal(json.member._id, 'membership-2');
			assert.equal(json.member.user.email, 'new@example.com');
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('enforces the stored user limit with an account-specific message', async () => {
		tenant.limit_users = 5;
		memberCount = 4;
		const server = await createServer();
		try {
			const res = await request(server, 'POST', '/team/members', {
				name: 'New User', email: 'new@example.com', password: 'password123',
			});
			const json = await res.json();
			assert.equal(res.status, 403);
			assert.equal(json.code, 'ACCOUNT_LIMIT');
			assert.equal(json.limit, 'users');
			assert.match(json.error, /account allows 5 users/);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('blocks additions to a formerly unlimited Free account and keeps its existing members listed', async () => {
		members = [{ _id: 'membership-2', role: 'member', user: { _id: 'existing-user', email: 'existing@example.com' } }];
		const server = await createServer();
		try {
			const list = await request(server, 'GET', '/team/members');
			assert.equal(list.status, 200);
			const body = await list.json();
			assert.equal(body.can_add_member, false);
			assert.equal(body.members[0]._id, 'membership-2');
			const add = await request(server, 'POST', '/team/members', { email: 'new@example.com' });
			assert.equal(add.status, 403);
			assert.deepEqual(await add.json(), { error: 'User limit reached. This account allows 1 user.', code: 'ACCOUNT_LIMIT', limit: 'users' });
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

it('rejects old invite links and acceptance requests', async () => {
	const { default: authRoutes } = await import('../routes/auth.js');
	const app = express();
	app.use(authRoutes);
	const server = app.listen(0, '127.0.0.1');
	try {
		await new Promise(resolve => server.once('listening', resolve));
		const url = `http://127.0.0.1:${server.address().port}/team-invite?token=legacy-invite`;
		for (const method of ['GET', 'POST']) {
			const res = await fetch(url, { method, headers: { accept: 'application/json' } });
			assert.equal(res.status, 410);
			assert.deepEqual(await res.json(), { error: 'Team invites are disabled' });
		}
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
});

import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import mongoose from '../model/mongoose.js';
import { Tenant } from '../modules/tenancy.js';
import { User } from '../model/user.js';
import { SystemSetting } from '../model/system_setting.js';
import { workspaceAiDailyLimit } from '../services/subscription_access_service.js';
import { TenantMember } from '../model/tenant_member.js';
import { Project } from '../model/project.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import {
	AdminAccountError,
	formatAdminAccount,
	getAdminAccount,
	listAdminAccounts,
	updateAdminAccount,
} from '../services/admin_account_service.js';

const originals = {
	tenantFind: Tenant.find,
	tenantFindById: Tenant.findById,
	tenantCountDocuments: Tenant.countDocuments,
	tenantFindOneAndUpdate: Tenant.findOneAndUpdate,
	userFindOne: User.findOne,
	userFindByIdAndUpdate: User.findByIdAndUpdate,
	memberFind: TenantMember.find,
	memberCountDocuments: TenantMember.countDocuments,
	projectCountDocuments: Project.countDocuments,
	noteCountDocuments: Note.countDocuments,
	memoryCountDocuments: Memory.countDocuments,
	urlCountDocuments: Url.countDocuments,
};

function queryResult(value) {
	const query = {
		select() { return query; },
		read() { return query; },
		populate() { return query; },
		sort() { return query; },
		skip() { return query; },
		limit() { return query; },
		lean: async () => value,
	};
	return query;
}

afterEach(() => {
	Tenant.find = originals.tenantFind;
	Tenant.findById = originals.tenantFindById;
	Tenant.countDocuments = originals.tenantCountDocuments;
	Tenant.findOneAndUpdate = originals.tenantFindOneAndUpdate;
	User.findOne = originals.userFindOne;
	User.findByIdAndUpdate = originals.userFindByIdAndUpdate;
	TenantMember.find = originals.memberFind;
	TenantMember.countDocuments = originals.memberCountDocuments;
	Project.countDocuments = originals.projectCountDocuments;
	Note.countDocuments = originals.noteCountDocuments;
	Memory.countDocuments = originals.memoryCountDocuments;
	Url.countDocuments = originals.urlCountDocuments;
});

describe('admin tenant accounts', () => {
	it('lists one inactive row per tenant with tenant-scoped counts', async () => {
		const tenantId = new mongoose.Types.ObjectId();
		let tenantFilter;
		Tenant.find = (filter) => {
			tenantFilter = filter;
			return queryResult([{
				_id: tenantId,
				host_id: 'host-1',
				name: 'Acme',
				is_active: false,
				plan: 'free',
				limit_projects: 3,
				limit_users: 5,
				limit_ai_workflows_per_day: 25,
				owner: { _id: new mongoose.Types.ObjectId(), name: 'Alice', email: 'alice@example.com' },
			}]);
		};
		Tenant.countDocuments = async () => 1;
		Project.countDocuments = async (filter) => {
			assert.equal(filter.host_id, 'host-1');
			return 2;
		};
		Note.countDocuments = async (filter) => {
			assert.equal(filter.host_id, 'host-1');
			return 4;
		};
		Memory.countDocuments = async () => 3;
		Url.countDocuments = async () => 2;
		TenantMember.countDocuments = async (filter) => {
			assert.equal(filter.tenant.toString(), tenantId.toString());
			return 3;
		};

		const result = await listAdminAccounts({ status: 'inactive' });
		assert.deepEqual(tenantFilter, { is_active: false });
		assert.equal(result.accounts[0]._id, tenantId.toString());
		assert.equal(result.accounts[0].owner.email, 'alice@example.com');
		assert.equal(result.accounts[0].projectCount, 2);
		assert.equal(result.accounts[0].memberCount, 3);
		assert.equal(result.accounts[0].itemCount, 9);
	});

	it('returns read-only members and synthesizes missing owner membership', async () => {
		const tenantId = new mongoose.Types.ObjectId();
		const ownerId = new mongoose.Types.ObjectId();
		Tenant.findById = () => queryResult({
			_id: tenantId,
			host_id: 'host-1',
			name: 'Acme',
			is_active: true,
			plan: 'pro',
			limit_projects: 0,
			limit_users: 0,
			limit_ai_workflows_per_day: 0,
			owner: { _id: ownerId, name: 'Alice', email: 'alice@example.com' },
			createdAt: new Date('2026-01-01T00:00:00.000Z'),
		});
		Project.countDocuments = async () => 1;
		Note.countDocuments = async () => 4;
		Memory.countDocuments = async () => 3;
		Url.countDocuments = async () => 3;
		TenantMember.find = () => queryResult([{
			_id: new mongoose.Types.ObjectId(),
			role: 'member',
			joined_at: new Date('2026-02-01T00:00:00.000Z'),
			user: { _id: new mongoose.Types.ObjectId(), name: 'Bob', email: 'bob@example.com' },
		}]);

		const account = await getAdminAccount(tenantId.toString());
		assert.equal(account.memberCount, 2);
		assert.deepEqual(account.members.map((member) => member.role), ['owner', 'member']);
		assert.equal(account.members[0].user.email, 'alice@example.com');
	});

	it('allows lower self-hosted limits on plan changes', async () => {
		const tenantId = new mongoose.Types.ObjectId();
		const updates = [];
		Tenant.findById = () => queryResult({ owner: new mongoose.Types.ObjectId() });
		Tenant.findOneAndUpdate = async (id, update, options) => { updates.push({ id, update, options }); return {}; };
		User.findByIdAndUpdate = async () => {};

		const account = await updateAdminAccount(tenantId.toString(), {
			plan: 'pro',
			limit_projects: 1,
		}, {
			isHosted: false,
			transaction: async (callback) => callback('session-1'),
			getAccount: async () => ({ _id: tenantId.toString() }),
		});
		assert.deepEqual(updates[0].id, { _id: tenantId.toString(), 'deletion.requested_at': null, plan: null });
		assert.deepEqual(updates[0].update, {
			plan: 'pro', limit_projects: 1, project_limit_override: true,
			$currentDate: { health_paid_since: true }, $unset: { health_initial_done: '' },
		});
		assert.deepEqual(account, { _id: tenantId.toString(), plan: 'pro', limit_projects: 1, owner: undefined });
		assert.equal(updates[0].options.session, 'session-1');
		assert.equal(Object.hasOwn(updates[0].update, 'limit_users'), false);
		assert.equal(Object.hasOwn(updates[0].update, 'limit_ai_workflows_per_day'), false);
	});

	it('rejects a stale admin plan write before changing the owner', async (t) => {
		const tenantId = new mongoose.Types.ObjectId();
		Tenant.findById = () => queryResult({ owner: new mongoose.Types.ObjectId(), plan: 'free' });
		const storedPlan = 'pro';
		Tenant.findOneAndUpdate = async (filter) => filter.plan === undefined || filter.plan === storedPlan ? {} : null;
		const ownerWrite = t.mock.method(User, 'findByIdAndUpdate', async () => {});
		await assert.rejects(updateAdminAccount(tenantId, { plan: 'team', owner_name: 'Renamed' }, {
			isHosted: false,
			transaction: async callback => callback('session-1'),
			getAccount: async () => ({}),
		}), { code: 'ACCOUNT_CHANGED', status: 409 });
		assert.equal(ownerWrite.mock.callCount(), 0);
	});

	it('preserves custom Team limits through a move to Pro and subsequent admin updates', async (t) => {
		const tenantId = new mongoose.Types.ObjectId();
		const limits = { limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 100 };
		const tenant = { plan: 'team', ...limits };
		Tenant.findById = () => queryResult({ ...tenant });
		t.mock.method(SystemSetting, 'findOne', async () => null);
		const write = t.mock.method(Tenant, 'findOneAndUpdate', async (_, update) => Object.assign(tenant, update));
		const save = fields => updateAdminAccount(tenantId, { plan: 'pro', ...limits, ...fields }, { getAccount: async () => ({}) });
		const result = await save();
		assert.deepEqual(write.mock.calls[0].arguments[1], { plan: 'pro', ...limits, project_limit_override: true, user_limit_override: true, ai_limit_override: true });
		assert.deepEqual(result, { plan: 'pro', ...limits, owner: undefined });
		await save({ name: 'Renamed' });
		assert.equal(await workspaceAiDailyLimit(tenant, null, { pro: 130 }), 100);
	});

	it('uses hosted request defaults while preserving explicit zero and legacy overrides', async (t) => {
		const tenantId = new mongoose.Types.ObjectId();
		const tenant = { plan: 'free', limit_projects: 1, limit_users: 0, limit_ai_workflows_per_day: 25 };
		Tenant.findById = () => queryResult({ ...tenant });
		t.mock.method(SystemSetting, 'findOne', async () => ({ value: { team: 315 } }));
		t.mock.method(Tenant, 'findOneAndUpdate', async (_, update) => Object.assign(tenant, update));
		const save = (fields) => updateAdminAccount(tenantId, fields, { isHosted: true, getAccount: async (_, hosted) => formatAdminAccount(tenant, {}, hosted) });
		assert.equal(formatAdminAccount(tenant, {}, true).limit_users, 1);
		let account = await save({ limit_users: 0 });
		assert.equal(tenant.user_limit_override, true);
		assert.equal(account.limit_users, 0);
		account = await save({ plan: 'team' });
		assert.deepEqual([account.limit_projects, account.limit_users, account.limit_ai_workflows_per_day], [0, 0, 315]);
		await save({ plan: 'free' });
		assert.equal(tenant.user_limit_override, true);
		assert.equal(tenant.limit_users, 0);
		Object.assign(tenant, { limit_users: 1, user_limit_override: undefined });
		account = await save({ plan: 'team' });
		assert.equal(account.limit_users, 1);
		assert.equal(tenant.user_limit_override, true);
	});

	it('preserves member limit provenance across repeated account form saves', async (t) => {
		const tenantId = new mongoose.Types.ObjectId();
		let tenant;
		Tenant.findById = () => queryResult({ ...tenant });
		t.mock.method(Tenant, 'findOneAndUpdate', async (_, update) => Object.assign(tenant, update));
		for (const [isHosted, stored, flag, displayed, savedFlag] of [
			[true, 0, undefined, 1, false],
			[true, 1, undefined, 1, undefined],
			[true, 0, true, 0, true],
			[true, 5, undefined, 5, undefined],
			[true, 1, false, 1, false],
			[false, 0, undefined, 0, undefined],
		]) {
			tenant = { plan: 'free', limit_projects: 1, limit_users: stored, limit_ai_workflows_per_day: 25, user_limit_override: flag };
			for (const name of ['Renamed', 'Renamed again']) {
				const { plan, limit_projects, limit_users } = formatAdminAccount(tenant, {}, isHosted);
				assert.equal(limit_users, displayed);
				const saved = await updateAdminAccount(tenantId, { name, plan, limit_projects, limit_users, is_active: true }, { isHosted, getAccount: async (_, hosted) => formatAdminAccount(tenant, {}, hosted) });
				assert.equal(saved.limit_users, displayed);
				assert.equal(tenant.limit_users, displayed);
				assert.equal(tenant.user_limit_override, savedFlag);
			}
		}
	});

	it('clears saved limits on reset without dropping unchanged overrides', async (t) => {
		const tenantId = new mongoose.Types.ObjectId();
		const tenant = { plan: 'pro', limit_projects: 10, limit_users: 8, limit_ai_workflows_per_day: 50, billing_free_limits: { limit_projects: 10, limit_users: 8, limit_ai_workflows_per_day: 50 } };
		Tenant.findById = () => queryResult(tenant);
		t.mock.method(SystemSetting, 'findOne', async () => null);
		const write = t.mock.method(Tenant, 'findOneAndUpdate', async () => ({}));
		const result = await updateAdminAccount(tenantId, { limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 100 }, { getAccount: async () => ({}) });
		assert.deepEqual(write.mock.calls[0].arguments[1], {
			limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 100,
			user_limit_override: false, ai_limit_override: false,
			$unset: { 'billing_free_limits.limit_users': '', 'billing_free_limits.limit_ai_workflows_per_day': '' },
		});
		assert.equal(result.$unset, undefined);
		assert.equal(result.user_limit_override, undefined);
	});

	it('rejects invalid limits and duplicate owner email', async () => {
		const tenantId = new mongoose.Types.ObjectId();
		Tenant.findById = () => queryResult({ owner: new mongoose.Types.ObjectId() });
		for (const limit_projects of [-1, 1.5]) {
			await assert.rejects(
				() => updateAdminAccount(tenantId.toString(), { limit_projects }),
				(err) => err instanceof AdminAccountError && err.status === 400,
			);
		}
		User.findOne = () => queryResult({ _id: new mongoose.Types.ObjectId() });
		await assert.rejects(
			() => updateAdminAccount(tenantId.toString(), { owner_email: 'used@example.com' }),
			(err) => err instanceof AdminAccountError && err.status === 409 && err.code === 'ACCOUNT_EMAIL_EXISTS',
		);
	});
});

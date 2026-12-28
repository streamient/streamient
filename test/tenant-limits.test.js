import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { accountLimits, hasProFeatureAccess, hasTeamFeatureAccess, workspaceAiDailyLimit } from '../services/subscription_access_service.js';
import { SystemSetting } from '../model/system_setting.js';
import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { Tenant, backfillTenantLimits, migrateFreeUserLimit, migrateUnlimitedPlan } from '../modules/tenancy.js';
import {
	normalizeTenantLimit,
	normalizeTenantLimits,
	resolvePlanTenantLimits,
	resolveStoredTenantLimits,
} from '../modules/tenant_limits.js';

describe('stored tenant limits', () => {
	it('resolves exact defaults for every plan', () => {
		assert.deepEqual(resolvePlanTenantLimits('free', true), {
			limit_projects: 1,
			limit_users: 1,
			limit_ai_workflows_per_day: 25,
		});
		assert.deepEqual(resolvePlanTenantLimits('pro'), {
			limit_projects: 10,
			limit_users: 3,
			limit_ai_workflows_per_day: 100,
		});
		assert.deepEqual(resolvePlanTenantLimits('team'), {
			limit_projects: 0,
			limit_users: 0,
			limit_ai_workflows_per_day: 300,
		});
	});

	it('lifts defaults only while a trial is active and retains custom limits', () => {
		const tenant = { plan: 'free', limit_users: 8 };
		const owner = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 60000) };
		assert.deepEqual(accountLimits(tenant, owner), { limit_projects: 0, limit_users: 8, limit_ai_workflows_per_day: 300 });
		assert.deepEqual(accountLimits({ plan: 'free', project_limit_override: true, limit_projects: 1, user_limit_override: true, limit_users: 1, ai_limit_override: true, limit_ai_workflows_per_day: 25 }, owner), resolvePlanTenantLimits('free', true));
		owner.trial_ends_at = new Date(0);
		assert.deepEqual(accountLimits(tenant, owner), resolveStoredTenantLimits(tenant));
		assert.deepEqual(accountLimits(tenant, { subscription_status: 'active' }), resolveStoredTenantLimits(tenant));
	});

	it('migrates the former Free defaults once and leaves custom accounts alone', async (t) => {
		let marker;
		t.mock.method(SystemSetting, 'findOne', async () => marker);
		t.mock.method(SystemSetting, 'findOneAndUpdate', async (_, update) => { marker = update.$set; });
		const migrate = t.mock.method(Tenant, 'updateMany', async () => ({}));
		await migrateFreeUserLimit();
		await migrateFreeUserLimit();
		assert.equal(migrate.mock.callCount(), 2);
		assert.deepEqual(migrate.mock.calls[1].arguments.slice(0, 2), [
			{ plan: 'pro', limit_projects: 1, limit_users: 5, limit_ai_workflows_per_day: 25, project_limit_override: { $ne: true }, user_limit_override: { $ne: true }, ai_limit_override: { $ne: true }, billing_free_limits: null }, { $set: { limit_projects: 0, limit_users: 0, limit_ai_workflows_per_day: 0 } },
		]);
		assert.deepEqual(migrate.mock.calls[0].arguments.slice(0, 2), [
			{ plan: 'free', limit_projects: 1, limit_users: 5, limit_ai_workflows_per_day: 25, user_limit_override: { $ne: true }, 'billing_free_limits.limit_users': { $ne: 5 } }, { $set: { limit_users: 0 } },
		]);
	});

	it('uses Pro trial limits and features until expiry while retaining stored overrides', async () => {
		const tenant = { plan: 'free' };
		const trial = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 60000), hosted_trial: { plan: 'pro', interval: 'year' } };
		assert.deepEqual(accountLimits(tenant, trial), resolvePlanTenantLimits('pro'));
		assert.equal(accountLimits({ ...tenant, user_limit_override: true, limit_users: 0 }, trial).limit_users, 0);
		assert.equal(hasProFeatureAccess(trial, 'free', true), true);
		assert.equal(hasTeamFeatureAccess(trial, 'free', true), false);
		const defaults = { pro: 130, team: 400 };
		assert.equal(await workspaceAiDailyLimit(tenant, trial, defaults), 130);
		assert.equal(await workspaceAiDailyLimit({ ...tenant, ai_limit_override: true, limit_ai_workflows_per_day: 25 }, trial, defaults), 25);
		trial.trial_ends_at = new Date(0);
		assert.equal(hasProFeatureAccess(trial, 'free', true), false);
		assert.deepEqual(accountLimits(tenant, trial), resolvePlanTenantLimits('free', true));
		assert.equal(await workspaceAiDailyLimit(tenant, trial, defaults), 25);
		assert.equal(hasTeamFeatureAccess(trial, 'team', true), true);
	});

	it('moves legacy Unlimited accounts only once, before new Pro accounts can be created', async (t) => {
		let marker;
		t.mock.method(SystemSetting, 'findOne', async () => marker);
		t.mock.method(SystemSetting, 'findOneAndUpdate', async (_, update) => { marker = update.$set; });
		const migrate = t.mock.method(Tenant, 'updateMany', async () => ({}));
		await migrateUnlimitedPlan();
		await migrateUnlimitedPlan();
		assert.equal(migrate.mock.callCount(), 2);
		const [filter, update] = migrate.mock.calls[0].arguments;
		assert.deepEqual(filter, { plan: 'pro' });
		assert.equal(update[0].$set.plan, 'team');
		assert.deepEqual(update[0].$set.ai_limit_override.$or[0], { $ne: [{ $ifNull: ['$limit_ai_workflows_per_day', 0] }, 0] });
		assert.deepEqual(migrate.mock.calls[1].arguments.slice(0, 2), [
			{ plan: 'free', limit_ai_workflows_per_day: { $exists: true, $ne: 25 } }, { $set: { ai_limit_override: true } },
		]);
	});

	it('shares paid AI defaults with current accounts and trials, preserving per-workspace overrides', async () => {
		const defaults = { pro: 130, team: 400 };
		const trial = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 60000) };
		assert.equal(await workspaceAiDailyLimit({ plan: 'pro', limit_ai_workflows_per_day: 100 }, null, defaults), 130);
		assert.equal(await workspaceAiDailyLimit({ plan: 'team' }, null, defaults), 400);
		assert.equal(await workspaceAiDailyLimit({ plan: 'team', limit_ai_workflows_per_day: 300, ai_limit_override: true }, null, defaults), 300);
		assert.equal(await workspaceAiDailyLimit({ plan: 'free' }, trial, defaults), 400);
		assert.equal(await workspaceAiDailyLimit({ plan: 'free' }, null, defaults), 25);
		assert.equal(await workspaceAiDailyLimit({ plan: 'team', limit_ai_workflows_per_day: 0 }, null, defaults), 0);
		assert.equal(await workspaceAiDailyLimit({ plan: 'pro', limit_ai_workflows_per_day: 30 }, null, defaults), 30);
		assert.equal(hasTeamFeatureAccess(null, 'pro', true), false);
		assert.equal(hasTeamFeatureAccess(trial, 'free', true), true);
		assert.equal(hasTeamFeatureAccess(null, 'team', true), true);
		assert.equal(hasTeamFeatureAccess(null, 'free', false), true);
	});

	it('accepts whole numbers including zero and rejects invalid values', () => {
		assert.equal(normalizeTenantLimit(0, 'limit_projects'), 0);
		assert.equal(normalizeTenantLimit('12', 'limit_users'), 12);
		for (const value of [-1, 1.5, '', null, true, Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(() => normalizeTenantLimit(value, 'limit_projects'), /whole number/);
		}
	});

	it('preserves stored values and fills only missing fields', () => {
		assert.deepEqual(resolveStoredTenantLimits({
			plan: 'free',
			limit_projects: 4,
			limit_users: 0,
		}, false), {
			limit_projects: 4,
			limit_users: 0,
			limit_ai_workflows_per_day: 25,
		});
		assert.deepEqual(normalizeTenantLimits({
			limit_projects: 3,
			limit_users: 4,
			limit_ai_workflows_per_day: 5,
		}), {
			limit_projects: 3,
			limit_users: 4,
			limit_ai_workflows_per_day: 5,
		});
	});

	it('uses the historical zero default and preserves identifiable custom member limits', () => {
		const original = { plan: 'free', limit_projects: 1, limit_users: 5, limit_ai_workflows_per_day: 25 };
		const proTrial = { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 60000), hosted_trial: { plan: 'pro' } };
		for (const tenant of [{}, { limit_users: 0 }, { limit_users: 1, user_limit_override: false }, { ...original, limit_users: 0, user_limit_override: false }]) {
			assert.equal(accountLimits(tenant).limit_users, 1);
			assert.equal(accountLimits(tenant, proTrial).limit_users, 3);
			assert.equal(accountLimits(tenant, { ...proTrial, hosted_trial: { plan: 'team' } }).limit_users, 0);
		}
		for (const [tenant, limit] of [
			[{ limit_users: 0, user_limit_override: true }, 0],
			[{ limit_users: 1 }, 1],
			[{ limit_users: 1, user_limit_override: true }, 1],
			[{ limit_users: 1, billing_free_limits: { limit_users: 1 } }, 1],
			[original, 5],
			[{ ...original, user_limit_override: true }, 5],
			[{ ...original, limit_projects: 2 }, 5],
			[{ ...original, billing_free_limits: { limit_users: 5 } }, 5],
		]) {
			assert.equal(accountLimits(tenant).limit_users, limit);
			assert.equal(accountLimits(tenant, proTrial).limit_users, limit);
		}
		assert.equal(resolveStoredTenantLimits({ limit_users: 0 }, false).limit_users, 0);
	});

	it('applies plan-aware Mongoose defaults for self-hosted and hosted accounts', (t) => {
		const isHosted = config.isHosted;
		t.after(() => { config.isHosted = isHosted; });
		const owner = new mongoose.Types.ObjectId();
		config.isHosted = false;
		const free = new Tenant({ host_id: new mongoose.Types.ObjectId().toString(), name: 'Free', owner, plan: 'free' });
		const pro = new Tenant({ host_id: new mongoose.Types.ObjectId().toString(), name: 'Pro', owner, plan: 'pro' });
		assert.equal(free.limit_projects, 1);
		assert.equal(free.limit_users, 0);
		assert.equal(free.limit_ai_workflows_per_day, 25);
		assert.equal(pro.limit_projects, 10);
		assert.equal(pro.limit_users, 3);
		assert.equal(pro.limit_ai_workflows_per_day, 100);
		config.isHosted = true;
		assert.equal(new Tenant({ owner }).limit_users, 1);
	});
});

describe('tenant limit backfill', () => {
	const originalUpdateMany = Tenant.updateMany;

	afterEach(() => {
		Tenant.updateMany = originalUpdateMany;
	});

	it('updates missing fields only and is idempotent', async () => {
		const calls = [];
		Tenant.updateMany = async (filter, update, options) => {
			calls.push({ filter, update, options });
			return { modifiedCount: calls.length <= 6 ? 1 : 0 };
		};
		assert.deepEqual(await backfillTenantLimits(), { migrated: 6 });
		assert.deepEqual(await backfillTenantLimits(), { migrated: 0 });
		assert.equal(calls.length, 18);
		for (const call of calls) {
			const field = Object.keys(call.update.$set)[0];
			assert.deepEqual(call.filter[field], { $exists: false });
			assert.equal(call.options.timestamps, false);
		}
	});
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import config, { resolveRequestHosted } from '../config.js';
import { Tenant } from '../modules/tenancy.js';

import {
	AccountProvisioningError,
	normalizeAccountProvisioningInput,
	provisionAccount,
	provisionSignupAccount,
} from '../services/account_provisioning_service.js';

function validInput(overrides = {}) {
	return {
		name: 'Acme Account',
		owner_name: 'Alice Owner',
		owner_email: 'alice@example.com',
		plan: 'free',
		limit_projects: 3,
		limit_users: 8,
		limit_ai_workflows_per_day: 40,
		...overrides,
	};
}

describe('account provisioning', () => {
	it('normalizes fields and supplies Free defaults when limits are omitted', () => {
		const input = validInput({ owner_email: ' Alice@Example.com ' });
		delete input.limit_projects;
		delete input.limit_users;
		delete input.limit_ai_workflows_per_day;
		const normalized = normalizeAccountProvisioningInput(input);
		assert.equal(normalized.owner_email, 'alice@example.com');
		assert.equal(normalized.limit_projects, 1);
		assert.equal(normalized.limit_users, config.isHosted ? 1 : 0);
		assert.equal(normalized.limit_ai_workflows_per_day, 25);
		assert.ok(normalized.password.length >= 24);
	});

	it('uses the request host for defaults and preserves an explicit hosted zero', async (t) => {
		t.mock.method(Tenant, 'create', async (tenants) => tenants);
		const options = {
			userModel: { create: async () => [{ _id: 'user', async save() {} }] },
			tenantMemberModel: { create: async () => {} },
			createDefaultProject: async () => {},
			transaction: async callback => callback('test-session'),
		};
		const hosted = resolveRequestHosted({ headers: { host: 's.lan', 'x-forwarded-host': 'app.s.lan' } });
		assert.equal(hosted, true);
		const input = validInput();
		delete input.limit_users;
		const defaults = await provisionAccount(input, { ...options, isHosted: hosted });
		assert.equal(defaults.tenant.limit_users, 1);
		assert.equal(defaults.tenant.user_limit_override, false);
		const unlimited = await provisionAccount({ ...input, limit_users: 0 }, { ...options, isHosted: hosted });
		assert.equal(unlimited.tenant.limit_users, 0);
		assert.equal(unlimited.tenant.user_limit_override, true);
		const selfHosted = await provisionAccount(input, { ...options, isHosted: false });
		assert.equal(selfHosted.tenant.limit_users, 0);
		assert.equal(selfHosted.tenant.user_limit_override, undefined);
	});

	it('rejects duplicate owner email with conflict', async () => {
		await assert.rejects(
			() => provisionAccount(validInput(), {
				userModel: { create: async () => { throw Object.assign(new Error('duplicate'), { code: 11000, keyPattern: { email: 1 } }); } },
				transaction: async (callback) => callback('session-1'),
			}),
			(err) => err instanceof AccountProvisioningError && err.status === 409 && err.code === 'ACCOUNT_EMAIL_EXISTS',
		);
	});


	it('creates every core record with one transaction session', async () => {
		const calls = [];
		const user = {
			_id: 'user-1',
			async save(options) {
				calls.push(['user.save', options]);
			},
		};
		const result = await provisionAccount(validInput(), {
			userModel: {
				findOne: async () => null,
				create: async (payload, options) => {
					calls.push(['user.create', payload, options]);
					return [Object.assign(user, payload[0])];
				},
			},
			tenantMemberModel: {
				create: async (payload, options) => calls.push(['membership.create', payload, options]),
			},
			createTenant: async (userId, name, data, options) => {
				calls.push(['tenant.create', userId, name, data, options]);
				return { _id: 'tenant-1', host_id: 'host-1', name };
			},
			createDefaultProject: async (userId, hostId, options) => {
				calls.push(['project.create', userId, hostId, options]);
				return { _id: 'project-1' };
			},
			transaction: async (callback) => callback('session-1'),
		});

		assert.equal(result.user.is_verified, true);
		assert.equal(result.user.verification_expires_at, undefined);
		assert.equal(result.user.host_id, 'host-1');
		assert.equal(result.user.tenant, 'tenant-1');
		assert.equal(calls.find((call) => call[0] === 'tenant.create')[3].limit_projects, 3);
		assert.equal(calls.find((call) => call[0] === 'membership.create')[1][0].role, 'owner');
		for (const call of calls.filter((entry) => ['user.create', 'user.save', 'tenant.create', 'membership.create', 'project.create'].includes(entry[0]))) {
			const options = call[0] === 'tenant.create' ? call[4] : call.at(-1);
			assert.equal(options.session, 'session-1');
		}
	});

	it('rejects negative and fractional limits before transaction', async () => {
		for (const field of ['limit_projects', 'limit_users', 'limit_ai_workflows_per_day']) {
			for (const value of [-1, 1.5]) {
				let started = false;
				await assert.rejects(
					() => provisionAccount(validInput({ [field]: value }), {
						transaction: async () => {
							started = true;
						},
					}),
					/whole number/,
				);
				assert.equal(started, false);
			}
		}
	});

	it('propagates failures through the transaction rollback path', async () => {
		let rolledBack = false;
		await assert.rejects(
			() => provisionAccount(validInput(), {
				userModel: {
					findOne: async () => null,
					create: async (payload) => [{ _id: 'user-1', ...payload[0], async save() {} }],
				},
				tenantMemberModel: { create: async () => [] },
				createTenant: async () => ({ _id: 'tenant-1', host_id: 'host-1' }),
				createDefaultProject: async () => {
					throw new Error('project create failed');
				},
				transaction: async (callback) => {
					try {
						return await callback('session-1');
					} catch (err) {
						rolledBack = true;
						throw err;
					}
				},
			}),
			/project create failed/,
		);
		assert.equal(rolledBack, true);
	});

	it('stores the checkout choice on the unverified owner while provisioning a Free workspace for 24-hour confirmation', async () => {
		const { user } = await provisionSignupAccount({ email: 'owner@example.com', name: 'Owner' }, {
			verificationToken: 'secret',
			signupCheckout: { plan: 'team', interval: 'year' },
			userModel: { create: async ([data]) => [{ ...data, _id: 'user', save: async () => {} }] },
			tenantMemberModel: { create: async () => [] },
			createTenant: async (_, name, data) => {
				assert.equal(data.plan, 'free');
				assert.equal(data.signup_checkout, undefined);
				return { _id: 'tenant', host_id: 'host' };
			},
			createDefaultProject: async () => {},
			transaction: async (callback) => callback('session'),
		});
		assert.equal(user.is_verified, false);
		assert.equal(user.is_active, true);
		assert.equal(user.verification_token, 'secret');
		assert.deepEqual(user.signup_checkout, { plan: 'team', interval: 'year' });
		assert.ok(Math.abs(user.verification_expires_at - user.verification_sent_at - 86400000) < 100);
		assert.ok(user.password.length >= 24);
	});

	it('public signup always provisions Free defaults', async () => {
		let provisioned;
		await provisionSignupAccount({
			email: 'owner@example.com',
			password: 'secret',
			name: 'Owner',
			plan: 'pro',
		}, {
			provisionAccount: async (input) => {
				provisioned = input;
				return { user: { email: input.owner_email }, tenant: { host_id: 'host-1' } };
			},
		});
		assert.equal(provisioned.plan, 'free');
		assert.equal(provisioned.limit_projects, 1);
		assert.equal(provisioned.limit_users, config.isHosted ? 1 : 0);
		assert.equal(provisioned.limit_ai_workflows_per_day, 25);
	});
});

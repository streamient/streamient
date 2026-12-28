import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import sharp from 'sharp';

import config from '../config.js';
import { Tenant } from '../modules/tenancy.js';
import * as whiteLabelService from '../services/white_label_service.js';

function setPath(obj, key, value) {
	const parts = key.split('.');
	let target = obj;
	for (const part of parts.slice(0, -1)) {
		target[part] ||= {};
		target = target[part];
	}
	target[parts.at(-1)] = value;
}

function tenantQuery(tenant) {
	return {
		select: () => ({
			lean: async () => tenant,
		}),
	};
}

describe('white-label service', () => {
	const originalTenantFindOne = Tenant.findOne;
	const originalTenantFindOneAndUpdate = Tenant.findOneAndUpdate;
	const originalWhiteLabelConfig = { ...config.whiteLabel, cloudflare: { ...config.whiteLabel.cloudflare } };
	const originalResolveCname = dns.resolveCname;
	let tenant;
	let tempDir;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streamient-wl-'));
		config.whiteLabel.assetsDir = path.join(tempDir, 'assets');
		config.whiteLabel.cnameTarget = 'app.streamient.com';
		config.whiteLabel.cloudflare = { apiToken: '', zoneId: '' };
		tenant = {
			_id: 'tenant-1',
			host_id: 'host-1',
			plan: 'free',
			settings: {
				white_label: {
					dns_name_custom: '',
					dns_verified: false,
					ssl_ready: false,
				},
			},
		};

		Tenant.findOne = () => tenantQuery(tenant);
		Tenant.findOneAndUpdate = (query, update) => {
			for (const [key, value] of Object.entries(update.$set || {})) {
				setPath(tenant, key, value);
			}
			return tenantQuery(tenant);
		};
	});

	afterEach(async () => {
		Tenant.findOne = originalTenantFindOne;
		Tenant.findOneAndUpdate = originalTenantFindOneAndUpdate;
		dns.resolveCname = originalResolveCname;
		config.whiteLabel = { ...originalWhiteLabelConfig, cloudflare: { ...originalWhiteLabelConfig.cloudflare } };
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	});

	it('normalizes custom domains and rejects platform hostnames', () => {
		assert.equal(whiteLabelService.normalizeCustomDomain('https://Brand.Example.com/login'), 'brand.example.com');
		assert.throws(
			() => whiteLabelService.normalizeCustomDomain('app.streamient.com'),
			/Use a domain you own/,
		);
	});

	it('does not treat Docker service hostnames as custom domains', () => {
		assert.equal(whiteLabelService.shouldResolveWhiteLabelHost('app'), false);
		assert.equal(whiteLabelService.shouldResolveWhiteLabelHost('streamient-app-1'), false);
		assert.equal(whiteLabelService.shouldResolveWhiteLabelHost('brand.example.com'), true);
	});

	it('allows Team branding and hides saved assets on a downgrade', async () => {
		tenant.plan = 'team';
		const source = path.join(tempDir, 'source.png');
		await sharp({
			create: {
				width: 260,
				height: 48,
				channels: 4,
				background: { r: 20, g: 40, b: 80, alpha: 1 },
			},
		}).png().toFile(source);

		const sourceSize = (await fs.stat(source)).size;
		const settings = await whiteLabelService.uploadAsset('host-1', 'logo', {
			filepath: source,
			size: sourceSize,
		}, {
			billingUser: null,
			isHosted: true,
		});

		assert.match(settings.logo_url, /^\/white-label-assets\/host-1\/logo\//);
		assert.equal(settings.logo.mime_type, 'image/png');

		for (const plan of ['free', 'pro']) {
			tenant.plan = plan;
			const locked = await whiteLabelService.getSettings('host-1', { isHosted: true });
			assert.equal(locked.logo_url, '');
			assert.ok(tenant.settings.white_label.logo.url);
			for (const kind of ['logo', 'favicon', 'login_logo']) {
				await assert.rejects(whiteLabelService.uploadAsset('host-1', kind, {}, { isHosted: true }), { status: 403, code: 'PLAN_LIMIT' });
			}
		}
		assert.equal((await whiteLabelService.getSettings('host-1', { isHosted: false })).logo_url, settings.logo_url);
	});

	it('returns a clear error when CNAME passes but Cloudflare env is missing', async () => {
		tenant.plan = 'team';
		tenant.settings.white_label.dns_name_custom = 'brand.example.com';
		dns.resolveCname = async () => ['app.streamient.com.'];

		await assert.rejects(
			() => whiteLabelService.verifyDomain('host-1', { billingUser: null, isHosted: true }),
			(err) => {
				assert.equal(err.code, 'CLOUDFLARE_NOT_CONFIGURED');
				assert.equal(err.status, 400);
				assert.equal(tenant.settings.white_label.dns_verified, true);
				return true;
			},
		);
	});
	it('deletes the old Cloudflare hostname when the custom domain changes and survives a delete failure', async () => {
		tenant.plan = 'team';
		Object.assign(tenant.settings.white_label, { dns_name_custom: 'old.example.com', cloudflare_custom_hostname_id: 'cf-1', cloudflare_status: 'active' });
		const deleted = [];
		const settings = await whiteLabelService.updateSettings('host-1', { dns_name_custom: 'new.example.com' }, {
			isHosted: true,
			deleteHostnameFn: async (id) => { deleted.push(id); throw new Error('cloudflare down'); },
		});
		assert.deepEqual(deleted, ['cf-1']);
		assert.equal(settings.dns_name_custom, 'new.example.com');
		assert.equal(tenant.settings.white_label.cloudflare_custom_hostname_id, '');
		assert.equal(tenant.settings.white_label.cloudflare_status, '');
	});

	it('keeps the old Cloudflare hostname when the new domain is rejected as a duplicate', async () => {
		tenant.plan = 'team';
		Object.assign(tenant.settings.white_label, { dns_name_custom: 'old.example.com', cloudflare_custom_hostname_id: 'cf-1' });
		Tenant.findOneAndUpdate = () => ({ select: () => ({ lean: async () => { throw Object.assign(new Error('dup'), { code: 11000 }); } }) });
		await assert.rejects(() => whiteLabelService.updateSettings('host-1', { dns_name_custom: 'taken.example.com' }, {
			isHosted: true,
			deleteHostnameFn: async () => assert.fail('must not delete'),
		}), (err) => err.status === 409);
	});

	it('keeps the Cloudflare hostname when the custom domain is unchanged', async () => {
		tenant.plan = 'team';
		Object.assign(tenant.settings.white_label, { dns_name_custom: 'brand.example.com', dns_verified: true, cloudflare_custom_hostname_id: 'cf-1', cloudflare_status: 'active' });
		await whiteLabelService.updateSettings('host-1', { dns_name_custom: 'https://Brand.Example.com/' }, {
			isHosted: true,
			deleteHostnameFn: async () => assert.fail('must not delete'),
		});
		assert.equal(tenant.settings.white_label.cloudflare_custom_hostname_id, 'cf-1');
		assert.equal(tenant.settings.white_label.cloudflare_status, 'active');
		assert.equal(tenant.settings.white_label.dns_verified, true);
	});
});

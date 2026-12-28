import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pug from 'pug';
import { load } from 'cheerio';
import QRCode from 'qrcode';
import { ANDROID_STORE_URL, IOS_STORE_URL, renderMobileAppsModal } from '../routes/mobile_apps.js';

function localPath(relativePath) {
	return fileURLToPath(new URL(`../${relativePath}`, import.meta.url));
}

describe('mobile apps', () => {
	it('renders the public store links and matching QR codes', async () => {
		let renderedView = '';
		let renderedData = null;
		await renderMobileAppsModal({}, {
			render(view, data) {
				renderedView = view;
				renderedData = data;
			},
			sendStatus(status) {
				assert.fail(`Unexpected status ${status}`);
			},
		});

		assert.equal(renderedView, 'ajax/mobile_apps_modal');
		assert.equal(renderedData.model.ios.url, 'https://apps.apple.com/app/id6800445223');
		assert.equal(renderedData.model.android.url, 'https://play.google.com/store/apps/details?id=com.streamient.mobile');
		const qrOptions = { type: 'svg', margin: 1, width: 180 };
		assert.equal(renderedData.model.ios.qrcode, await QRCode.toString(renderedData.model.ios.url, qrOptions));
		assert.equal(renderedData.model.android.qrcode, await QRCode.toString(renderedData.model.android.url, qrOptions));
	});

	it('wires the authenticated navbar modal without SPA navigation', () => {
		const client = readFileSync(localPath('public/js/app.js'), 'utf8');
		const css = readFileSync(localPath('public/css/app.css'), 'utf8');
		const web = readFileSync(localPath('routes/web.js'), 'utf8');
		const templatePath = localPath('views/ajax/mobile_apps_modal.pug');
		const html = pug.renderFile(templatePath, {
			model: {
				ios: { url: IOS_STORE_URL, qrcode: '<svg></svg>' },
				android: { url: ANDROID_STORE_URL, qrcode: '<svg></svg>' },
			},
			icon: (name) => `<span data-icon="${name}"></span>`,
		});
		const modalInitStart = client.indexOf('function initMobileBetaModal()');
		const modalInitEnd = client.indexOf("\ndocument.addEventListener('DOMContentLoaded'", modalInitStart);
		const modalInit = client.slice(modalInitStart, modalInitEnd);

		const renderNavbar = (billing) => load(pug.renderFile(localPath('views/layout.pug'), {
			user: { name: 'Owner', email: 'owner@example.invalid' }, page: 'dashboard', is_hosted: true, streamient_demo_mode: false,
			product_updates_enabled: true, managani_browser: {}, openpanel: {}, hyperdx: {}, icon: () => '', ...billing,
		}));
		const $ = renderNavbar({ is_trialing: true, billing_action_label: 'Trial ends in 3 days' });
		const actions = $('.st-navbar-actions').children();
		for (const [index, selector] of ['.product-updates-nav-link', '.st-mobile-beta-header-link', '.st-support-button', '#billing-action'].entries()) {
			assert.ok(actions.eq(index).is(selector));
		}
		const mobile = actions.filter('.st-mobile-beta-header-link');
		assert.equal(mobile.length, 1);
		assert.equal(mobile.text(), 'Download mobile apps');
		assert.ok(mobile.hasClass('d-none') && mobile.hasClass('d-md-inline-flex'));
		assert.equal(mobile.attr('data-bs-target'), '#mobileBetaModal');
		assert.equal(mobile.attr('data-bs-toggle'), 'modal');
		assert.equal($('#mobileBetaModal #mobileBetaModalLabel').text(), 'Streamient mobile apps');
		assert.equal($('#billing-action').attr('href'), '/settings/subscription');
		assert.equal($('#billing-action-label').text(), 'Trial ends in 3 days');
		assert.ok($('#billing-action').hasClass('btn-warning'));
		assert.ok(!$('#billing-action').hasClass('d-none'));
		assert.ok(renderNavbar({ trial_available: true, billing_action_label: 'Start trial' })('#billing-action').hasClass('btn-warning'));
		assert.ok(renderNavbar({ billing_action_label: 'Upgrade' })('#billing-action').hasClass('btn-outline-warning'));
		assert.ok(renderNavbar({})('#billing-action').hasClass('d-none'));
		assert.equal(renderNavbar({ is_hosted: false })('#billing-action').length, 0);
		assert.ok(web.indexOf('router.use(requireAuth, requireTenant);') < web.indexOf("router.get('/ajax/mobile-apps', renderMobileAppsModal);"));
		assert.match(web, /import \{ renderMobileAppsModal \} from '\.\/mobile_apps\.js';/);
		assert.match(modalInit, /fetch\('\/ajax\/mobile-apps'\)/);
		assert.match(modalInit, /loaded \|\| loading/);
		assert.doesNotMatch(modalInit, /navigateTo|mountCurrent|location\.reload/);
		assert.match(css, /#mobileBetaModal a\.btn-primary[\s\S]*color: var\(--st-ink\)/);
		assert.match(css, /#mobileBetaModal \.text-muted[\s\S]*color: var\(--st-muted\) !important/);
		assert.match(html, /href="https:\/\/apps\.apple\.com\/app\/id6800445223"/);
		assert.match(html, /href="https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.streamient\.mobile"/);
		assert.match(html, /role="img" aria-label="QR code for the App Store"/);
		assert.match(html, /role="img" aria-label="QR code for Google Play"/);
		assert.match(html, /rel="noopener noreferrer"/);
		assert.doesNotMatch(html, /public beta|TestFlight/i);
	});
});

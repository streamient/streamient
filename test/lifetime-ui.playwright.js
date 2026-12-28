// Set PLAYWRIGHT_MODULE to an installed Playwright module. Uses only intercepted fixture requests.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pug from 'pug';
import { hostedPlanLimits } from '../services/subscription_access_service.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
	channel: 'chrome',
	args: ['--disable-background-networking', '--no-first-run'],
});
const origin = 'http://127.0.0.1:9817';
const checkoutUrl = 'https://checkout.example.invalid/fixture';
const code = 'EXAMPLE';
const orderId = 'b121d510-7d5f-4377-98ca-0995cb90b64f';
const defaults = { team_projects: 20, pro_ai_daily: 1000, team_ai_daily: 5000 };
const limits = { limit_projects: 10, limit_users: 3, limit_ai_workflows_per_day: 1000 };
const teamLimits = { limit_projects: 20, limit_users: 10, limit_ai_workflows_per_day: 5000 };
const planLimits = hostedPlanLimits({ pro: 100, team: 300 });
const locals = { v: 'fixture', csrf_token: 'fixture-csrf', is_hosted: true, icon: () => '', openpanel: {} };
const subscription = pug.compileFile('views/ajax/section/settings/_subscription_content.pug');
const templates = Object.fromEntries(['auth/register', 'auth/verify', 'admin/lifetime', 'admin/account_edit'].map(view => [view, pug.compileFile('views/' + view + '.pug')]));
const signupPath = '/signup?plan=pro&interval=lifetime&code=' + code;
const subscriptionPath = '/settings/subscription?plan=pro&interval=lifetime&code=' + code;

async function fixture(width, currency) {
	const context = await browser.newContext({ viewport: { width, height: 850 }, serviceWorkers: 'block' });
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	const errors = [];
	const writes = [];
	let enabled = true, signupConflict = true, checkoutConflict = true, releaseConflict = true, order = null;
	let offer = { enabled: false };
	let session;
	const canResume = () => order?.state === 'pending' && session === 'open';
	const canRetry = () => enabled && order?.state === 'pending' && session === 'missing';
	let discount = 1000;
	let partner;
	page.on('pageerror', error => errors.push(error.message));
	await context.route('**/*', async route => {
		const req = route.request();
		const url = new URL(req.url());
		const method = req.method();
		const path = url.pathname;
		const json = (json, status = 200) => route.fulfill({ json, status });
		const html = body => route.fulfill({ body, contentType: 'text/html; charset=utf-8' });
		if (req.url() === checkoutUrl) return html('<h1>Fixture checkout</h1>');
		if (url.origin !== origin) {
			errors.push('Unexpected outbound URL ' + req.url());
			return route.abort();
		}
		if (path.startsWith('/static/')) {
			const file = 'public/' + path.replace(/^\/static\/(?:v-fixture\/)?/, '');
			const body = await readFile(file).catch(() => null);
			if (!body) return route.fulfill({ status: 404 });
			const contentType = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : undefined;
			return route.fulfill({ body, contentType });
		}
		const render = (view, extra = {}) => html(templates[view]({ ...locals, ...extra }));
		if (method !== 'GET') {
			const write = { path, method, csrf: req.headers()['x-csrf-token'], accept: req.headers().accept, data: req.postData() };
			writes.push(write);
		}
		if (path === '/signup' && method === 'GET') return render('auth/register', { process: { env: { ENABLE_SIGNUP: 'true' } }, checkout: { plan: 'pro', interval: 'lifetime', code } });
		if (path === '/signup') return signupConflict ? json({ code: 'lifetime_unavailable', error: 'Offer is paused.' }, 409) : json({ redirect_to: '/verify' });
		if (path === '/verify' && method === 'GET') return render('auth/verify', { token: 'fixture-email' });
		if (path === '/verify') return route.fulfill({ status: 303, headers: { location: subscriptionPath } });
		if (path === '/settings/subscription') {
			const canManage = !url.searchParams.has('member');
			const panel = subscription({
				...locals, plan: 'free', plan_prices: { pro: { month: 15, year: 150 }, team: { month: 45, year: 450 } },
				plan_limits: planLimits, billing_currency: currency, account_limits: planLimits.free,
				trial_available: true, can_upgrade: !order, can_manage_billing: canManage, can_choose_pro: true,
				lifetime_browser: true, lifetime_state: order?.state,
			});
			return html('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="csrf-token" content="fixture-csrf"><script src="/static/js/csrf.js"></script><link rel="stylesheet" href="/static/css/admin_vendor.css"><main class="container subscription-panel">' + panel + '</main>');
		}
		if (path === '/billing/lifetime') {
			const entered = url.searchParams.get('code') || '';
			if (enabled && !order && entered && entered !== code) return json({ error: 'Partner code unavailable.', code: 'lifetime_unavailable' }, 409);
			const quotes = enabled && !order ? ['pro', 'team'].map(plan => {
				const list = plan === 'pro' ? 19900 : 59900;
				return { plan, currency, list, subtotal: entered ? list - list * discount / 10000 : list, limits: plan === 'pro' ? limits : teamLimits, code: entered, discount_bps: entered ? discount : 0 };
			}) : [];
			return json({ enabled: enabled && !order, order: order && { ...order, can_resume: canResume(), can_retry: canRetry() }, quotes });
		}
		if (path === '/billing/lifetime/checkout') {
			if (checkoutConflict) return json({ error: 'Subscription checkout is pending.', code: 'lifetime_unavailable' }, 409);
			if (order) {
				if (canRetry()) session = 'open';
				return canResume() ? json({ url: checkoutUrl }) : json({ error: 'Checkout unavailable.' }, 409);
			}
			if (!enabled) return json({ error: 'Offer is paused.' }, 409);
			if (req.postDataJSON().quote?.discount_bps !== discount) return json({ error: 'Review the updated terms.', code: 'lifetime_quote_changed' }, 409);
			session = 'missing';
			order = { ...req.postDataJSON(), state: 'pending', limits };
			return json({ error: 'Could not open checkout.' }, 503);
		}
		if (path === '/admin/lifetime') return render('admin/lifetime', { activeNav: 'lifetime' });
		if (path === '/admin/accounts/fixture/edit') return render('admin/account_edit', { account: { _id: 'fixture', name: 'Fixture workspace', plan: 'free', lifetime_state: 'pending', owner: { name: 'Fixture Owner', email: 'owner@example.invalid' }, ...limits } });
		if (path === '/admin/api/accounts/fixture') return json({ account: { lifetime_state: 'pending', plan: 'free', ...limits } });
		if (path === '/admin/api/lifetime') return json({ offer, defaults, cap: 100, reserved: Number(releaseConflict), sold: 7, codes: partner ? [{ ...partner, used: Number(releaseConflict) }] : [] });
		if (path === '/admin/api/lifetime/offer') {
			const { expected_offer, confirm_enable, ...fields } = req.postDataJSON();
			offer = { ...offer, ...fields };
			return json({ offer });
		}
		if (path === '/admin/api/lifetime/partner') {
			partner = req.postDataJSON();
			return json({ partner });
		}
		if (path === '/admin/api/lifetime/release') {
			if (releaseConflict) return json({ error: 'Checkout has not expired unpaid.' }, 409);
			return json({ released: true });
		}
		if (path === '/admin/api/lifetime/sales.csv') return route.fulfill({ body: 'id,currency,refunded\n' + orderId + ',usd,0\n', headers: { 'Content-Disposition': 'attachment; filename="streamient-lifetime.csv"' } });
		errors.push('Unexpected fixture path ' + path);
		return route.fulfill({ status: 404 });
	});

	const open = path => page.goto(origin + path);
	const press = name => page.getByRole('button', { name, exact: true }).click();
	const fill = (name, value) => page.getByLabel(name, { exact: true }).fill(value);
	const visible = text => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible' });
	const submit = () => writes.at(-1);
	const payload = () => JSON.parse(submit().data);
	const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Page overflows at ' + width);
	try {
		await open(signupPath);
		await visible('one-time Pro lifetime offer');
		await fits();
		await fill('Name', 'Fixture Owner');
		await fill('Email', 'owner@example.invalid');
		await press('Sign Up');
		await visible('Offer is paused.');
		assert.equal(await page.getByText('Email already registered').count(), 0);
		await press('OK');
		signupConflict = false;
		await press('Sign Up');
		await page.waitForURL('**/verify');
		assert.equal(payload().code, code);
		await press('Confirm my email');
		await page.waitForURL('**/settings/subscription?*');
		await visible(currency === 'eur' ? '€179.10 EUR before tax' : '$179.10 USD before tax');
		await visible('10% off');
		await visible('midnight UTC');
		for (const [plan, expected] of [['pro', limits], ['team', teamLimits]]) {
			for (const [field, value] of Object.entries(expected)) assert.equal(await page.locator(`[data-quote="${plan}"] [data-limit="${field}"]`).textContent(), value.toLocaleString('en'));
		}
		assert.equal(writes.filter(write => write.path === '/billing/lifetime/checkout').length, 0);
		await fits();

		await fill('Partner code (optional)', 'INVALID');
		await press('Apply partner code');
		await visible('Partner code unavailable.');
		assert.equal(await page.getByRole('button', { name: 'Continue to Pro lifetime checkout' }).isVisible(), false);
		await fill('Partner code (optional)', '');
		await press('Apply partner code');
		await visible(currency === 'eur' ? '€199.00 EUR before tax' : '$199.00 USD before tax');
		await fill('Partner code (optional)', 'example');
		await press('Apply partner code');
		await visible('10% off');
		await press('Continue to Pro lifetime checkout');
		await visible('Subscription checkout is pending.');
		const quote = { plan: 'pro', currency, list: 19900, subtotal: 17910, limits, code, discount_bps: 1000 };
		assert.deepEqual(payload(), { plan: 'pro', code, quote });
		checkoutConflict = false;
		discount = 500;
		await press('Continue to Pro lifetime checkout');
		await visible('Review the updated terms.');
		await visible('5% off');
		assert.equal(order, null);
		assert.deepEqual(payload().quote, quote);
		await press('Continue to Pro lifetime checkout');
		await visible('Could not open checkout.');
		assert.deepEqual(payload().quote, { ...quote, subtotal: 18905, discount_bps: 500 });

		const resume = page.locator('[data-lifetime-resume]');
		const retry = page.getByRole('button', { name: 'Retry checkout' });
		await press('Refresh lifetime status');
		await retry.waitFor();
		assert.equal(await resume.isVisible(), false);
		assert.equal(await page.locator('[data-buy]:visible').count(), 0);
		enabled = false;
		await retry.click();
		await visible('Checkout unavailable.');
		assert.equal(await retry.isVisible(), false);
		enabled = true;
		await open('/settings/subscription');
		await retry.click();
		await page.waitForURL(checkoutUrl);
		assert.deepEqual(payload(), { plan: 'pro', code });

		enabled = false;
		for (session of ['missing', 'processing', 'expired']) {
			await open('/settings/subscription');
			await visible('Checkout is pending');
			assert.equal(await resume.isVisible(), false, session);
			assert.equal(await retry.isVisible(), false, session);
			assert.equal(await page.locator('[data-buy]:visible').count(), 0);
		}
		session = 'open';
		await press('Refresh lifetime status');
		await resume.waitFor();
		session = 'expired';
		await press('Resume checkout');
		await visible('Checkout unavailable.');
		assert.equal(await resume.isVisible(), false);
		session = 'open';
		await open('/settings/subscription?lifetime=return');
		await visible('Payment confirmation is delayed');
		assert.equal(await page.getByRole('link', { name: /Subscribe to/ }).count(), 0);
		await press('Resume checkout');
		await page.waitForURL(checkoutUrl);
		assert.deepEqual(payload(), { plan: 'pro', code });
		await open('/settings/subscription');
		await visible('Checkout is pending');
		for (const [state, message] of [['disputed', 'Lifetime access is paused'], ['refunded', 'Lifetime access has ended'], ['active', 'Payment confirmed']]) {
			order.state = state;
			await press('Refresh lifetime status');
			await visible(message);
			assert.equal(await page.getByRole('button', { name: 'Resume checkout' }).isVisible(), false);
		}
		order = null;
		await press('Refresh lifetime status');
		await visible('previous lifetime order is no longer shown');
		await open('/settings/subscription?member');
		assert.equal(await page.locator('[data-lifetime]').count(), 0);
		await open('/settings/subscription');
		await page.locator('[data-lifetime-refresh]:enabled').waitFor({ state: 'attached' });
		assert.equal(await page.locator('[data-lifetime]').isVisible(), false);
		assert.equal(await page.getByRole('link', { name: 'Subscribe to Pro monthly' }).isVisible(), true);
		await open('/settings/subscription?lifetime=return');
		await visible('No current lifetime order was found.');

		await open('/admin/lifetime');
		await visible('New sales are off.');
		await visible('100 places in this region');
		await visible('Unsaved fields');
		await page.locator('#team_projects').press('Enter');
		await visible('Offer saved. Sales are off.');
		assert.deepEqual(payload(), { ...defaults, expected_offer: { enabled: false } });
		assert.equal(offer.enabled, false);
		offer.team_projects = 37;
		delete offer.team_ai_daily;
		await open('/admin/lifetime');
		await visible('Unsaved fields');
		assert.equal(await page.getByLabel('Team projects').inputValue(), '37');
		assert.equal(await page.getByLabel('Team daily AI workflows').inputValue(), '5000');
		await press('Save limits and enable sales');
		await press('Cancel');
		assert.equal(writes.filter(write => write.path.endsWith('/offer')).length, 1);
		await fits();
		await fill('Team projects', '35');
		await fill('Pro daily AI workflows', '47');
		await fill('Team daily AI workflows', '90');
		await press('Save limits and enable sales');
		await press('Enable sales');
		await visible('New sales are enabled.');
		assert.deepEqual(payload(), { enabled: true, confirm_enable: true, team_projects: 35, pro_ai_daily: 47, team_ai_daily: 90, expected_offer: { team_projects: 37, pro_ai_daily: 1000, enabled: false } });
		offer.enabled = false;
		await fill('Team projects', '10');
		await press('Save offer limits');
		await visible('Offer saved. Sales are off.');
		assert.deepEqual(payload(), { team_projects: 10, pro_ai_daily: 47, team_ai_daily: 90, expected_offer: { enabled: true, team_projects: 35, pro_ai_daily: 47, team_ai_daily: 90 } });
		await press('Save limits and enable sales');
		await press('Enable sales');
		await visible('New sales are enabled.');
		await press('Stop new sales');
		await visible('New sales stopped.');
		assert.deepEqual(payload(), { enabled: false });

		await press('Create partner code');
		assert.equal(await page.getByLabel('Discount (basis points)').inputValue(), '1000');
		assert.equal(await page.getByLabel('Commission (basis points)').inputValue(), '2000');
		await fill('Code', 'qa_partner-2');
		await fill('Partner attribution', '<Fixture Partner>');
		await fill('Expires (UTC)', '2099-03-01T10:20:35.123');
		await fill('Use cap', '2');
		await fill('Discount (basis points)', '1234');
		await fill('Commission (basis points)', '2345');
		await press('Save partner code');
		await visible('<Fixture Partner>');
		assert.deepEqual(payload(), { code: 'QA_PARTNER-2', partner: '<Fixture Partner>', expires_at: '2099-03-01T10:20:35.123Z', cap: 2, discount_bps: 1234, commission_bps: 2345, enabled: true });
		await press('Edit partner code QA_PARTNER-2');
		assert.equal(await page.getByLabel('Partner attribution').getAttribute('readonly'), '');
		await page.getByLabel('Enabled for new reservations').uncheck();
		await press('Save partner code');
		await visible('Disabled');
		assert.equal(payload().enabled, false);
		assert.equal(payload().expires_at, '2099-03-01T10:20:35.123Z');
		const download = page.waitForEvent('download');
		await page.getByRole('link', { name: 'Download sales and refunds CSV' }).click();
		assert.equal((await download).suggestedFilename(), 'streamient-lifetime.csv');

		await fill('Order ID', orderId);
		await press('Verify and release hold');
		await press('Verify and release');
		await visible('Checkout has not expired unpaid.');
		await press('OK');
		releaseConflict = false;
		await press('Verify and release hold');
		await press('Verify and release');
		await visible('Expired hold released.');
		assert.deepEqual(payload(), { id: orderId });
		await visible('0 reserved');
		await open('/admin/accounts/fixture/edit');
		assert.equal(await page.getByLabel('Plan', { exact: true }).isDisabled(), true);
		assert.equal(await page.getByLabel('Projects', { exact: true }).isDisabled(), true);
		await press('Save Changes');
		await visible('Account updated');
		assert.deepEqual(Object.keys(payload()), ['name', 'owner_name', 'owner_email', 'is_active']);

		for (const write of writes.filter(write => write.path !== '/verify')) {
			assert.equal(write.csrf, 'fixture-csrf', write.path);
			if (write.path !== '/admin/api/accounts/fixture') assert.equal(write.accept, 'application/json', write.path);
		}
		assert.deepEqual(errors, []);
		console.log('Lifetime browser fixture passed at ' + width + ' (' + currency.toUpperCase() + ')');
	} finally {
		await context.close();
	}
}

try {
	await fixture(1440, 'usd');
	await fixture(390, 'eur');
} finally {
	await browser.close();
}

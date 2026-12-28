import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from 'cheerio';
import pug from 'pug';
import { hostedPlanLimits } from '../services/subscription_access_service.js';

const render = pug.compileFile(new URL('../views/ajax/section/settings/_subscription_content.pug', import.meta.url).pathname);
const planLimits = hostedPlanLimits({ pro: 100, team: 375 });
const locals = {
	account_limits: planLimits.free,
	billing_currency: 'usd',
	can_manage_billing: true,
	can_upgrade: true,
	can_choose_pro: true,
	csrf_token: 'trial-csrf',
	plan: 'free',
	plan_limits: planLimits,
	plan_prices: { pro: { month: 15, year: 150 }, team: { month: 45, year: 450 } },
	trial_available: true,
};

test('compares hosted plan prices, features and configured limits in the local billing currency', () => {
	for (const [currency, symbol] of [['usd', '$'], ['eur', '€']]) {
		const $ = load(render({ ...locals, billing_currency: currency }));
		assert.deepEqual($('thead th[scope="col"]').map((_, cell) => $(cell).text()).get(), ['Plan detail', 'Free', 'Pro', 'Team']);
		assert.deepEqual($('tbody tr').slice(0, 2).map((_, row) => $(row).find('td').text()).get(), [`${symbol}0${symbol}15${symbol}45`, `${symbol}0${symbol}150${symbol}450`]);
		const workflows = $('tbody tr').filter((_, row) => $(row).find('th').text() === 'Built-in AI workflows per day');
		assert.deepEqual(workflows.find('td').map((_, cell) => $(cell).text()).get(), ['25', '100', '375']);
		assert.deepEqual($('tbody tr').eq(3).find('td').map((_, cell) => $(cell).text()).get(), ['1', '3', 'Unlimited']);
		assert.match($('dl').text(), /Members \(including the owner\)1/);
		for (const feature of ['Project activity', 'Memory Health']) {
			const row = $('tbody tr').filter((_, tr) => $(tr).find('th').text() === feature);
			assert.deepEqual(row.find('td').map((_, cell) => $(cell).text()).get(), ['Not included', 'Included', 'Included']);
		}
		assert.match($('#subscription-ai-limits').text(), /own API key for unlimited workflows on every plan, including Free/);
		assert.match($('#subscription-ai-limits').text(), /short-term rate limits/);
		assert.match($('body').text(), new RegExp(`per workspace in ${currency.toUpperCase()}`));
		assert.doesNotMatch($('body').text(), /\$49|\$99|introductory/i);
	}
});

test('team settings share the member-limit form across direct and in-app navigation', () => {
	const direct = pug.compileFile('views/settings/team.pug');
	const partial = pug.compileFile('views/ajax/section/settings/team.pug');
	assert.ok(direct.dependencies.includes('views/ajax/section/settings/_team_content.pug'));
	for (const limit of [1, 3, 0]) {
		const $ = load(partial({ account_limits: { limit_users: limit }, can_manage_team: true, user: { _id: 'owner' }, icon: () => '', v: 'test' }));
		assert.equal($('#team-member-form[hidden]').length, Number(limit === 1));
		assert.equal($('#team-member-limit[role="status"]:not([hidden])').length, Number(limit === 1));
		assert.equal($('#team-members-list').length, 1);
	}
});

test('AI settings explain unlimited BYOK, provider billing and short-term limits', () => {
	const html = pug.renderFile(new URL('../views/ajax/section/settings/_ai_settings_content.pug', import.meta.url).pathname);
	const text = load(html)('#byo-ai-form').text();
	assert.match(text, /unlimited workflows on every plan, including Free/);
	assert.match(text, /provider bills you directly/);
	assert.match(text, /short-term rate limits/);
});

test('Lifetime AI settings show the purchased ceiling and what happens without a key', () => {
	const account_limits = { limit_ai_workflows_per_day: 5000 };
	const html = pug.renderFile('views/ajax/section/settings/_ai_settings_content.pug', { lifetime_state: 'active', account_limits });
	const text = load(html)('#byo-ai-form').text();
	assert.match(text, /requires your own OpenAI or Gemini key/);
	assert.match(text, /Removing the last key stops AI workflows/);
	assert.match(text, /5,000 workflows per day.*midnight UTC/);
	assert.doesNotMatch(text, /unlimited|works without a key/);
});

test('shows checkout cadence and the trial only to eligible owners', () => {
	const $ = load(render(locals));
	const checkoutLinks = page => page('a[href^="/billing/checkout"]').map((_, link) => page(link).attr('href')).get();
	assert.deepEqual(checkoutLinks($), [
		'/billing/checkout?plan=pro&interval=month',
		'/billing/checkout?plan=pro&interval=year',
		'/billing/checkout?plan=team&interval=month',
		'/billing/checkout?plan=team&interval=year',
	]);
	assert.deepEqual($('form[action="/billing/trial"] input[name="_csrf"]').map((_, input) => $(input).val()).get(), ['trial-csrf', 'trial-csrf']);
	assert.deepEqual($('form[action="/billing/trial"] button[name="plan"]').map((_, button) => $(button).val()).get(), ['pro', 'team']);

	const oversized = load(render({ ...locals, can_choose_pro: false }));
	assert.deepEqual(checkoutLinks(oversized), checkoutLinks($).slice(2));
	assert.equal(oversized('form[action="/billing/trial"] button[name="plan"]').val(), 'team');
	assert.match(oversized('body').text(), /at most 3 members/);

	for (const gate of [{ user: { verification_expires_at: new Date() } }, { can_manage_billing: false }, { has_managed_subscription: true }]) {
		const gated = load(render({ ...locals, ...gate }));
		assert.deepEqual(checkoutLinks(gated), []);
		assert.equal(gated('form[action="/billing/trial"]').length, 0);
		assert.equal(gated('.subscription-confirmation + .retry-subscription[hidden]').length, Number(Boolean(gate.user)));
		assert.equal(gated('a[href="/billing/portal"]').length, Number(Boolean(gate.has_managed_subscription)));
	}

	const trial = load(render({ ...locals, account_limits: planLimits.team, is_trialing: true, trial_available: false, trial_ends_text: 'Trial ends in 2 days' }));
	assert.equal(trial('h3.card-title').first().text(), 'Team trial');
	assert.match(trial('.alert-info').text(), /Trial ends in 2 days/);
	assert.equal(trial('form[action="/billing/trial"]').length, 0);
	assert.deepEqual(checkoutLinks(trial), checkoutLinks($));

	const pro = load(render({ ...locals, account_limits: planLimits.pro, is_trialing: true, trial_plan: 'pro', trial_available: false, billing_user: { hosted_trial: { plan: 'pro', interval: 'year' } } }));
	assert.equal(pro('h3.card-title').first().text(), 'Pro trial');
	assert.equal(pro('a[href^="/billing/checkout"].btn-primary').attr('href'), '/billing/checkout?plan=pro&interval=year');
	assert.equal(pro('form[action="/billing/trial"]').length, 0);

	for (const status of ['trialing', 'trial_expired']) {
		const expired = load(render({ ...locals, is_trialing: false, trial_available: false, billing_user: { subscription_status: status, hosted_trial: { plan: 'team', interval: 'year' } } }));
		assert.equal(expired('h3.card-title').first().text(), 'Free');
		assert.equal(expired('form[action="/billing/trial"]').length, 0);
		assert.deepEqual(checkoutLinks(expired).slice(2), ['/billing/checkout?plan=team&interval=year', '/billing/checkout?plan=team&interval=month']);
		assert.equal(expired('a[href^="/billing/checkout"].btn-primary').attr('href'), '/billing/checkout?plan=team&interval=year');
	}
});

test('offers lifetime only in eligible owner sessions and withholds recurring checkout for locked orders', () => {
	const owner = { ...locals, lifetime_browser: true };
	assert.equal(load(render(owner))('[data-lifetime][hidden]').length, 1);
	for (const gate of [{ lifetime_browser: false }, { can_manage_billing: false }, { can_upgrade: false }, { user: { verification_expires_at: new Date() } }]) {
		assert.equal(load(render({ ...owner, ...gate }))('[data-lifetime]').length, 0);
	}
	for (const state of ['pending', 'active', 'disputed']) {
		const $ = load(render({ ...owner, lifetime_state: state, is_trialing: true, has_managed_subscription: true }));
		assert.equal($('[data-lifetime]:not([hidden])').attr('data-can-upgrade'), 'false');
		assert.match($('#subscription-ai-limits').text(), /Lifetime plans require your own API key/);
		assert.doesNotMatch($('#subscription-ai-limits').text(), /unlimited workflows/);
		assert.equal($('a[href^="/billing/"], form[action="/billing/trial"]').length, 0);
		assert.doesNotMatch($('h3.card-title').first().text(), /trial/);
	}
});

test('admin account edits show disabled billing controls when lifetime owns the plan', () => {
	const renderAccount = pug.compileFile('views/admin/account_edit.pug');
	const account = { _id: 'account', name: 'Example workspace', plan: 'free', lifetime_state: 'pending' };
	const $ = load(renderAccount({ account, icon: () => '', v: 'test' }));
	assert.equal($('#plan:disabled, #limit-projects:disabled, #limit-users:disabled, #limit-ai-workflows:disabled').length, 4);
	assert.equal($('#name:disabled, button[type="submit"]:disabled').length, 0);
	assert.match($('#account-lifetime-lock').text(), /Lifetime billing \(pending\)/);
});

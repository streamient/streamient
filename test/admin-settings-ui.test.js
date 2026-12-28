import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import pug from 'pug';

import swaggerSpec from '../swagger.js';

describe('backend admin settings UI', () => {
	it('refreshes plan defaults from the save response and omits unchanged AI overrides', async () => {
		const source = fs.readFileSync(new URL('../public/js/admin_accounts.js', import.meta.url), 'utf8');
		const saved = [];
		let submit;
		const fields = {
			'edit-account-form': { addEventListener: (_, fn) => { submit = fn; }, querySelector: () => ({}) },
			plan: { value: 'free' },
			name: { value: 'Workspace' },
			'limit-projects': { value: 1, get valueAsNumber() { return Number(this.value); } },
			'limit-users': { value: 1, get valueAsNumber() { return Number(this.value); } },
			'limit-ai-workflows': { value: 25, get valueAsNumber() { return Number(this.value); } },
		};
		const document = { getElementById: id => fields[id] || { value: 'name', dataset: {}, addEventListener() {} }, querySelectorAll: () => [] };
		let account = { plan: 'team', limit_projects: 0, limit_users: 0, limit_ai_workflows_per_day: 315 };
		const fetch = async (_, options) => {
			const input = JSON.parse(options.body);
			saved.push(input);
			if (input.limit_ai_workflows_per_day !== undefined) account = { ...account, limit_ai_workflows_per_day: input.limit_ai_workflows_per_day };
			return { ok: true, json: async () => ({ account }) };
		};
		const fragment = source.slice(source.indexOf('const editForm ='), source.indexOf('async function deleteAccount'));
		vm.runInNewContext(fragment, { document, fetch, parseResponse: res => res.json(), showToast() {} });
		const save = () => submit({ preventDefault() {} });
		fields.plan.value = 'team';
		await save();
		assert.equal(fields['limit-ai-workflows'].value, 315);
		fields.name.value = 'Renamed';
		await save();
		assert.deepEqual([saved[1].name, saved[1].plan, saved[1].limit_projects, saved[1].limit_users], ['Renamed', 'team', 0, 0]);
		fields['limit-ai-workflows'].value = 80;
		await save();
		await save();
		assert.deepEqual(saved.map(row => row.limit_ai_workflows_per_day), [undefined, undefined, 80, undefined]);
	});

	it('renders Settings navigation and configured AI defaults', () => {
		const render = pug.compileFile(new URL('../views/admin/settings.pug', import.meta.url).pathname);
		const html = render({
			title: 'Settings',
			activeNav: 'settings',
			is_hosted: true,
			ai_limits: { pro: 105, team: 310 },
			v: 'test',
			icon: () => '',
		});

		assert.match(html, /<h1[^>]*>Settings<\/h1>/);
		assert.match(html, /class="nav-link active" href="\/admin\/settings"/);
		assert.match(html, /id="settings-nav-managani"/);
		assert.match(html, /id="settings-nav-custom-code"/);
		assert.match(html, /id="ai-limit-pro"[^>]*value="105"/);
		assert.match(html, /id="ai-limit-team"[^>]*value="310"/);
		assert.match(html, /id="managani-base-url"/);
		assert.match(html, /only the base URL/);
		assert.match(html, /id="managani-site-key"/);
		assert.match(html, /id="managani-site-secret"/);
		assert.match(html, /id="custom-js-snippet"/);
		assert.match(html, /id="custom-css-snippet"/);
		assert.doesNotMatch(html, /placeholder=/);
	});

	it('renders the Team defaults and shows separate workspace charges, estimates and unpriced usage', async () => {
		const { hostedPlanLimits } = await import('../services/subscription_access_service.js');
		const locals = { title: 'Test', activeNav: 'accounts', is_hosted: true, v: 'test', icon: () => '' };
		const render = (name, values) => pug.renderFile(new URL('../views/admin/' + name + '.pug', import.meta.url).pathname, { ...locals, ...values });
		const plan_limits = hostedPlanLimits({ pro: 125, team: 315 });
		assert.match(render('account_new', { plan_limits }), /value="team"[^>]*data-limit-ai-workflows="315"/);
		const account = { plan: 'team', members: [], ...plan_limits.team };
		const html = render('account_edit', { account, ai_usage: { workflows: 5, byok_workflows: 3, calls: 6, byok_calls: 3, input_tokens: 100, output_tokens: 20, cached_tokens: 10, thinking_tokens: 3, reported_usd: 0.0023, reported_calls: 1, estimated_usd: 0.013, estimated_calls: 1, unpriced_calls: 1 } });
		assert.match(html, /\$0\.0023/);
		assert.match(html, /\$0\.013/);
		assert.match(html, /Cost unavailable/);
		assert.match(render('account_edit', { account, ai_usage: null }), /Usage is unavailable/);
	});

	it('saves incrementally without reload or section replacement calls', () => {
		const source = fs.readFileSync(new URL('../public/js/admin_settings.js', import.meta.url), 'utf8');
		assert.match(source, /fetch\('\/admin\/api\/settings\/managani'/);
		assert.match(source, /fetch\('\/admin\/api\/settings\/custom-code'/);
		assert.match(source, /setButtonLoading/);
		assert.match(source, /Swal\.fire/);
		assert.doesNotMatch(source, /location\.reload|location\.href|navigateTo|loadSection|innerHTML/);
	});

	it('renders CSS, Managani, and JS in authenticated footer order only', () => {
		const appLayout = fs.readFileSync(new URL('../views/layout.pug', import.meta.url), 'utf8');
		const authLayout = fs.readFileSync(new URL('../views/auth_layout.pug', import.meta.url), 'utf8');
		const adminLayout = fs.readFileSync(new URL('../views/admin/layout.pug', import.meta.url), 'utf8');
		const cssIndex = appLayout.indexOf('custom_footer_code.css_snippet');
		const managaniIndex = appLayout.indexOf('const __managaniScriptUrl');
		const jsIndex = appLayout.indexOf('custom_footer_code.js_snippet');

		assert.ok(cssIndex > -1);
		assert.ok(managaniIndex > cssIndex);
		assert.ok(jsIndex > managaniIndex);
		assert.match(appLayout, /data-site-key=managani_browser\.site_key/);
		assert.match(appLayout, /data-user-token=managani_browser\.user_token/);
		assert.doesNotMatch(authLayout, /managani_browser|custom_footer_code/);
		assert.doesNotMatch(adminLayout, /managani_browser|custom_footer_code/);
	});

	it('uses the top navigation Support trigger without the floating Managani launcher', () => {
		const appLayout = fs.readFileSync(new URL('../views/layout.pug', import.meta.url), 'utf8');
		const styles = fs.readFileSync(new URL('../public/css/streamient-tabler.css', import.meta.url), 'utf8');

		assert.match(appLayout, /if typeof managani_browser !== 'undefined' && managani_browser\s+button\.me-2\.btn\.btn-sm\.btn-link\.feedback-click\.st-support-button\(type=`button` data-managani-widget-open="default" [^)]*\)/);
		assert.match(appLayout, /script\(async id="streamient-managani-widget" src=__managaniScriptUrl data-site-key=managani_browser\.site_key data-user-token=managani_browser\.user_token data-auto-button="false" data-auto-track-interactions="false"\)/);
		assert.match(styles, /\.st-support-button\s*\{\s*display: none;/);
		assert.match(styles, /body\.st-template1:has\(\[data-managani-widget-instance="default"\] \[data-tab="chat"\]\) \.st-support-button\s*\{\s*display: inline-flex;/);
		assert.match(styles, /\.st-support-button:hover\s*\{[^}]*background: var\(--st-panel-muted\);[^}]*text-decoration: none;/);
	});

	it('keeps backend navigation readable on hover', () => {
		const styles = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');

		assert.match(styles, /body\.backend-admin \.navbar-dark \.navbar-nav \.nav-link:hover,[\s\S]*background: rgba\(255, 255, 255, 0\.08\);[\s\S]*color: var\(--tblr-navbar-active-color, #ffffff\);/);
	});

	it('documents both backend settings APIs with admin-session security', () => {
		for (const path of ['/admin/api/settings/managani', '/admin/api/settings/custom-code']) {
			assert.ok(swaggerSpec.paths[path]);
			assert.deepEqual(swaggerSpec.paths[path].get.security, [{ AdminSession: [] }]);
			assert.deepEqual(swaggerSpec.paths[path].put.security, [{ AdminSession: [] }]);
			assert.deepEqual(swaggerSpec.paths[path].get.servers, [{ url: '/', description: 'Root application endpoint' }]);
		}
	});
});

it('excludes the generated token field in the settings page and dialog', () => {
	for (const view of ['settings/tokens', 'ajax/section/settings/tokens']) {
		const html = pug.renderFile(new URL('../views/' + view + '.pug', import.meta.url).pathname, { icon: () => '', user: { name: 'QA', email: 'qa@example.test' }, openpanel: {}, hyperdx: {}, projects: [], v: 'test' });
		assert.match(html, /<input\b(?=[^>]*class="[^"]*new-token-value)(?=[^>]*\bdata-managani-ignore\b)[^>]*>/);
	}
});

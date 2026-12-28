import { it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import nodemailer from 'nodemailer';
import pug from 'pug';
import { load } from 'cheerio';
import authRoutes from '../routes/auth.js';
import { signupSession } from '../routes/web.js';
import config from '../config.js';
import { sendVerificationEmail, wasEmailAccepted } from '../services/email_service.js';
import { SystemSetting } from '../model/system_setting.js';
import { User } from '../model/user.js';
import { MagicLink } from '../model/magic_link.js';
import { verifyMagicLink } from '../services/magic_link_service.js';
import { LifetimePilot } from '../model/lifetime_pilot.js';
import { lifetimeCode, validateLifetimeSignup } from '../services/lifetime_service.js';
import { checkoutSelection } from '../services/subscription_access_service.js';
import { deactivateExpiredSignups } from '../modules/scheduler.js';
import { listAccessibleTenantsForUser, Tenant } from '../modules/tenancy.js';
import { Project } from '../model/project.js';
import { publicSessionId } from '../services/user_session_service.js';

const source = readFileSync(new URL('../routes/auth.js', import.meta.url), 'utf8');
const email = 'owner@example.invalid';
const name = 'Chrome QA A&B <tag> " $&';
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; }, set() {}, render(_view, data) { this.body = data; }, redirect(url) { this.location = url; } });
const query = (value) => ({ select() { return this; }, lean: async () => value });

function routes(send = sendVerificationEmail, legacySignup) {
	const handlers = {};
	const calls = [];
	const user = { _id: '123456789abcdef123456789', email, name, tenant: 'tenant', host_id: 'host', is_verified: false, verification_expires_at: new Date(Date.now() + 86400000) };
	const dependencies = {
		router: { post: (path, ...fns) => { handlers[path] = fns.at(-1); }, get: (path, ...fns) => { handlers['GET ' + path] = fns.at(-1); } },
		signupLimiter: null, requireAuth: null, checkoutSelection, config, lifetimeCode, validateLifetimeSignup, URLSearchParams, crypto, Buffer, process: { env: { ENABLE_SIGNUP: 'true' } }, asString: String, log: { warn() {}, error() {} },
		provisionSignupAccount: async (input, options) => {
			assert.deepEqual(Object.keys(input), ['name', 'email']);
			if (user.verification_token) throw Object.assign(new Error('Email already registered'), { code: 'ACCOUNT_EMAIL_EXISTS' });
			user.verification_token = options.verificationToken;
			user.signup_checkout = options.signupCheckout;
			return { user, tenant: { _id: user.tenant, host_id: user.host_id } };
		},
		ensureCollections: async () => {}, applyTenantContextToSession: (session, tenant) => Object.assign(session, { host_id: tenant.host_id, tenantId: tenant.tenantId, memberRole: tenant.role }),
		regenerateSession: async (req) => { req.session = {}; }, recordSuccessfulLogin: async () => {}, hydrateSessionForUser: async (req, owner) => { req.session.userId = owner._id; req.session.host_id = owner.host_id; },
		initializeSignupBilling: async () => calls.push('billing'), enqueueHelpmonksSignupSequence: async () => calls.push('sequence'),
		sendSignupNotificationEmail: async () => calls.push('notification'), sendWelcomeEmail: async () => calls.push('welcome'),
		sendVerificationEmail: send, wasEmailAccepted,
		PendingSignup: { findOne: async ({ token }) => token === legacySignup?.token ? legacySignup : null, deleteMany: async () => {} },
		disconnectMemberSockets: async () => calls.push('disconnect'), User, verifyMagicLink,
		mongoose: { connection: { transaction: callback => callback('signup-transaction') } },
		startHostedTrial: async (input, session) => {
			assert.equal(input.host_id, user.host_id);
			assert.equal(input.owner, user._id);
			assert.equal(input.isHosted, true);
			assert.equal(session, 'signup-transaction');
			calls.push(['trial', input.selection]);
			return 'started';
		},
	};
	runInNewContext(source.slice(source.indexOf('async function cleanupPendingSignups'), source.indexOf('// ---- Login ----')) + source.slice(source.indexOf("router.post('/magic'"), source.indexOf("router.all('/magic'")), dependencies);
	return { handlers, user, calls };
}

it('signs in immediately, sends a named confirmation and verifies once by POST, including across browsers', async t => {
	let message;
	const originalSmtp = config.smtp;
	config.smtp = { servers: [{ name: 'signup-greeting-test', host: 'smtp.example.invalid', port: 1025, from: 'test@example.invalid' }] };
	t.after(() => { config.smtp = originalSmtp; });
	t.mock.method(SystemSetting, 'findOne', async () => null);
	t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async data => { message = data; return { accepted: [data.to] }; } }));
	const { handlers, user, calls } = routes();
	const req = { body: { email, name, password: 'ignored' }, session: { prior: true }, isHosted: true };
	const res = response();
	await handlers['/signup'](req, res);
	assert.equal(res.body.redirect_to, '/dashboard');
	assert.equal(req.session.signupExpiresAt, +user.verification_expires_at);
	assert.equal(req.session.userId, user._id);
	assert.equal(req.session.prior, undefined);
	assert.deepEqual(calls, []);
	assert.equal(message.to, email);
	assert.equal(message.subject, 'Confirm your Streamient account');
	assert.ok(message.html.includes('<p>Hi Chrome QA A&amp;B &lt;tag&gt; &quot; $&amp;,</p>'));
	const token = message.html.match(/verify\?token=([^"]+)/)[1];
	assert.ok(!message.html.includes(user.verification_token));
	t.mock.method(User, 'findOne', () => query(user));
	let claimed = false;
	const claim = t.mock.method(User, 'findOneAndUpdate', (filter, update) => {
		assert.equal(filter.verification_token, user.verification_token);
		assert.equal(filter.email, email);
		assert.ok(filter.verification_expires_at.$gt < user.verification_expires_at);
		assert.equal(update.$unset.verification_token, 1);
		if (claimed) return query(null);
		claimed = true;
		return query({ ...user, is_verified: true, verification_expires_at: undefined });
	});
	await handlers['GET /verify']({ query: { token } }, res);
	assert.equal(res.body.token, token);
	assert.equal(claim.mock.callCount(), 0);
	const verify = { body: { token }, session: { prior: true }, isHosted: true };
	await handlers['/verify'](verify, res);
	assert.equal(res.location, '/dashboard');
	assert.equal(verify.session.prior, undefined);
	assert.equal(verify.session.userId, user._id);
	await handlers['/verify'](verify, res);
	assert.ok(res.body.error);
	assert.deepEqual(calls, ['disconnect', 'billing', 'sequence', 'notification', 'welcome']);
	t.mock.method(SystemSetting, 'findOne', async ({ key }) => key.endsWith('.subject') ? { value: 'Confirm {{name}}' } : null);
	await sendVerificationEmail(email, 'token +/&?', name, 'https://signup.example.invalid/');
	assert.equal(message.subject, 'Confirm ' + name);
	assert.ok(message.html.includes('https://signup.example.invalid/verify?token=token%20%2B%2F%26%3F'));
});

it('submits the selected plan from a hosted signup link with the registration form', async () => {
	const signup = authRoutes.stack.find(layer => layer.route?.path === '/signup' && layer.route.methods.get).route.stack[0].handle;
	const render = pug.compileFile('views/auth/register.pug');
	const form = (query, isHosted = true) => {
		const res = response();
		signup({ query, isHosted }, res);
		return load(render({ ...res.body, process: { env: { ENABLE_SIGNUP: 'true' } }, openpanel: {} }))('#signup-form');
	};
	const annual = form({ plan: 'team', interval: 'year' });
	assert.match(annual.text(), /7-day Team trial.*annual billing choice/);
	let submit, posted;
	const signupForm = {
		dataset: annual.data(),
		querySelector: selector => ({ value: selector === '#name' ? name : email }),
		addEventListener: (_, handler) => { submit = handler; },
	};
	runInNewContext(readFileSync(new URL('../public/js/auth.js', import.meta.url), 'utf8'), {
		document: { addEventListener: (_, ready) => ready(), querySelector: () => null, getElementById: id => id === 'signup-form' ? signupForm : null },
		window: { location: { assign() {} } },
		fetch: async (url, options) => { posted = [url, options.method, JSON.parse(options.body)]; return Response.json({ redirect_to: '/dashboard' }); },
	});
	await submit({ preventDefault() {} });
	assert.deepEqual(posted, ['/signup', 'POST', { name, email, plan: 'team', interval: 'year' }]);
	signupForm.dataset = form({}).data();
	await submit({ preventDefault() {} });
	assert.deepEqual(posted, ['/signup', 'POST', { name, email, plan: 'free' }]);
	assert.equal(form({ plan: 'pro' }).attr('data-interval'), 'month');
	for (const query of [{}, { plan: 'free' }, { plan: ['pro', 'team'] }, { plan: 'team', interval: 'week' }]) {
		assert.equal(form(query).attr('data-plan'), 'free');
	}
	assert.equal(form({ plan: 'team' }, false).attr('data-plan'), 'free');
});

it('remembers the trial signup choice across browsers and resends, then consumes it once on confirmation', async t => {
	let user;
	t.mock.method(User.collection, 'findOne', async (_, { projection }) => {
		assert.notEqual(projection?.signup_checkout, 1);
		const { signup_checkout, ...visible } = user;
		return visible;
	});
	t.mock.method(User.collection, 'findOneAndUpdate', async (_, update, { projection }) => {
		const prior = { ...user };
		if (projection?.signup_checkout === 0) delete prior.signup_checkout;
		if (update.$unset) {
			assert.equal(update.$unset.signup_checkout, 1);
			user = { ...user, ...update.$set };
			for (const field of Object.keys(update.$unset)) delete user[field];
		}
		return prior;
	});
	for (const plan of ['pro', 'team']) for (const interval of ['month', 'year']) {
		const tokens = [];
		const { handlers, user: account, calls } = routes(async (_, token) => { tokens.push(token); return { accepted: [email] }; });
		user = account;
		const req = { body: { name, email, plan, interval }, isHosted: true, authMethod: 'session', userId: user._id };
		const signup = response();
		await handlers['/signup'](req, signup);
		assert.equal(signup.body.redirect_to, '/dashboard');
		assert.deepEqual(user.signup_checkout, { plan, interval });
		await handlers['/api/v1/signup/resend'](req, response());
		assert.equal(tokens.length, 2);
		assert.equal(tokens[0], tokens[1]);
		assert.deepEqual(calls, []);
		const verify = { body: { token: tokens[1], plan: 'free', interval: 'other' }, isHosted: true, session: {} };
		const res = response();
		await handlers['/verify'](verify, res);
		assert.equal(res.location, '/dashboard?trial=started');
		assert.deepEqual(calls.filter(Array.isArray), [['trial', { plan, interval }]]);
		assert.equal(user.signup_checkout, undefined);
		const replay = response();
		await handlers['/verify'](verify, replay);
		assert.ok(replay.body.error);
		assert.equal(replay.location, undefined);
		assert.equal(calls.filter(call => call === 'billing').length, 1);
	}
});

it('carries lifetime and partner intent across confirmation without calling the trial service', async t => {
	const before = config.isHosted;
	config.isHosted = true;
	t.after(() => { config.isHosted = before; });
	let token;
	const { handlers, user, calls } = routes(async (_, value) => { token = value; return { accepted: [email] }; });
	const req = { body: { name, email, plan: 'pro', interval: 'lifetime' }, isHosted: true, session: {} };
	const get = authRoutes.stack.find(layer => layer.route?.path === '/signup' && layer.route.methods.get).route.stack[0].handle;
	t.mock.method(LifetimePilot, 'findById', () => query({ offer: { enabled: true, pro_ai_daily: 1, team_ai_daily: 2, team_projects: 3 }, codes: [{ code: 'EXAMPLE', enabled: true, expires_at: '2099-01-01', cap: 1 }], orders: [] }));
	const signupPage = response();
	await get({ isHosted: true, query: { ...req.body, code: 'example' }, session: req.session }, signupPage);
	const html = pug.renderFile('views/auth/register.pug', { ...signupPage.body, process: { env: { ENABLE_SIGNUP: 'true' } }, openpanel: {} });
	const form = load(html)('#signup-form');
	assert.equal(form.attr('data-code'), 'EXAMPLE');
	assert.match(form.text(), /one-time Pro lifetime offer/);
	assert.doesNotMatch(form.text(), /trial|renew/);
	await handlers['/signup'](req, response());
	assert.equal(user.signup_checkout.code, 'EXAMPLE');
	t.mock.method(User, 'findOne', () => query(user));
	t.mock.method(User, 'findOneAndUpdate', () => query({ ...user }));
	const res = response();
	await handlers['/verify']({ body: { token, plan: 'team', interval: 'month' }, session: {}, isHosted: true }, res);
	assert.equal(res.location, '/settings/subscription?plan=pro&interval=lifetime&code=EXAMPLE');
	assert.deepEqual(calls.filter(Array.isArray), []);
});

it('returns the lifetime conflict code when the offer closes before signup', async t => {
	const before = config.isHosted;
	config.isHosted = true;
	t.after(() => { config.isHosted = before; });
	const { handlers } = routes();
	const res = response();
	t.mock.method(LifetimePilot, 'findById', () => query(null));
	await handlers['/signup']({ body: { name, email, plan: 'team', interval: 'lifetime' }, isHosted: true, session: {} }, res);
	assert.equal(res.statusCode, 409);
	assert.equal(res.body.code, 'lifetime_unavailable');
});

it('uses the current owner’s plan and interval when an older signup email confirms the account', async t => {
	const legacy = { email, token: 'a'.repeat(64) };
	let owner;
	t.mock.method(User.collection, 'findOne', async (filter, { projection }) => {
		assert.equal(filter.email, email);
		assert.equal(projection?.signup_checkout, undefined);
		return { _id: owner._id, verification_expires_at: owner.verification_expires_at };
	});
	t.mock.method(User, 'findOneAndUpdate', (filter, update) => {
		assert.equal(String(filter._id), owner._id);
		assert.equal(filter.is_verified, false);
		assert.equal(update.$unset.signup_checkout, 1);
		return query({ ...owner });
	});
	for (const [plan, interval, destination] of [
		['team', 'year', '/dashboard?trial=started'],
		['pro', 'month', '/dashboard?trial=started'],
		['free', undefined, '/dashboard'],
	]) {
		const { handlers, user, calls } = routes(async () => ({ accepted: [email] }), legacy);
		await handlers['/signup']({ body: { name, email, plan, interval }, isHosted: true }, response());
		owner = user;
		const res = response();
		await handlers['/verify']({ body: { token: legacy.token }, session: {}, isHosted: true }, res);
		assert.equal(res.location, destination);
		assert.deepEqual(calls.filter(Array.isArray), interval ? [['trial', { plan, interval }]] : []);
	}
});

for (const plan of ['pro', 'free']) it(`allows the pending owner to switch to ${plan} without changing the confirmation link or deadline`, async t => {
	const tokens = [];
	const { handlers, user, calls } = routes(async (_, token) => { tokens.push(token); return { accepted: [email] }; });
	const req = { body: { name, email, plan: 'team', interval: 'year' }, isHosted: true, session: {} };
	await handlers['/signup'](req, response());
	const prior = { ...user };
	let current = { ...user };
	const replace = t.mock.method(User, 'updateOne', async (filter, update) => {
		assert.equal(filter.is_active, true);
		assert.equal(filter.is_verified, false);
		assert.ok(filter.verification_expires_at.$gt < prior.verification_expires_at);
		if (filter.email !== email || filter._id !== user._id || filter.host_id !== user.host_id || current.is_verified) return { matchedCount: 0 };
		if (plan === 'free') {
			assert.deepEqual({ ...update.$unset }, { signup_checkout: 1 });
			delete current.signup_checkout;
		} else {
			assert.deepEqual(Object.keys(update.$set), ['signup_checkout']);
			Object.assign(current, update.$set);
		}
		return { matchedCount: 1 };
	});
	t.mock.method(User, 'findOne', () => query(prior));
	t.mock.method(User, 'findOneAndUpdate', (filter, update, options) => {
		assert.equal(options.returnDocument, 'before');
		assert.equal(options.session, 'signup-transaction');
		assert.equal(filter.verification_token, prior.verification_token);
		if (current.is_verified) return query(null);
		const previous = current;
		current = { ...current, ...update.$set };
		delete current.signup_checkout;
		return query(previous);
	});
	if (plan === 'free') {
		for (const [body, session] of [
			[{ name, email, plan: 'free' }, {}],
			[{ name, email }, req.session],
			[{ name, email, plan: 'team', interval: 'week' }, req.session],
			[{ name, email, plan: 'free' }, { ...req.session, impersonating: true }],
			[{ name, email, plan: 'free' }, { ...req.session, memberRole: 'member' }],
			[{ name, email: 'other@example.invalid', plan: 'free' }, req.session],
			[{ name, email, plan: 'free' }, { ...req.session, host_id: 'other' }],
		]) {
			const rejected = response();
			await handlers['/signup']({ ...req, body, session }, rejected);
			assert.equal(rejected.statusCode, 409);
			assert.deepEqual(current.signup_checkout, { plan: 'team', interval: 'year' });
		}
		assert.equal(replace.mock.callCount(), 2);
	}
	const changed = response();
	await handlers['/signup']({ ...req, body: plan === 'free' ? { name, email, plan } : { name, email, plan, interval: 'month' } }, changed);
	assert.equal(changed.body.redirect_to, '/dashboard');
	assert.equal(tokens.length, 1);
	assert.equal(req.session.signupExpiresAt, +prior.verification_expires_at);
	const confirm = response();
	const verify = { body: { token: tokens[0] }, isHosted: true, session: {} };
	await handlers['/verify'](verify, confirm);
	assert.equal(confirm.location, plan === 'free' ? '/dashboard' : '/dashboard?trial=started');
	await handlers['/verify'](verify, response());
	assert.deepEqual(calls.filter(Array.isArray), plan === 'free' ? [] : [['trial', { plan: 'pro', interval: 'month' }]]);
	if (plan === 'free') {
		const tooLate = response();
		await handlers['/signup']({ ...req, body: { name, email, plan: 'free' } }, tooLate);
		assert.equal(tooLate.statusCode, 409);
	}
});

it('defaults to Free for invalid or non-hosted signup choices and to monthly for a paid plan alone', async () => {
	async function signup(selection, isHosted = true) {
		const { handlers, user } = routes(async () => ({ accepted: [email] }));
		await handlers['/signup']({ body: { name, email, ...selection }, isHosted }, response());
		return user.signup_checkout;
	}
	for (const selection of [{}, { plan: 'free' }, { plan: 'other' }, { plan: ['team'] }, { plan: 'team', interval: 'week' }, { plan: 'pro', interval: ['month'] }]) {
		assert.equal(await signup(selection), undefined);
	}
	assert.equal(await signup({ plan: 'pro' }, false), undefined);
	assert.deepEqual(await signup({ plan: 'pro' }), { plan: 'pro', interval: 'month' });
});

it('keeps access after delivery failure and claims resends without changing the deadline or link', async t => {
	const tokens = [];
	const { handlers, user } = routes(async (_email, token) => {
		tokens.push(token);
		if (tokens.length === 1) throw Error('offline');
		return { accepted: [email] };
	});
	const req = { body: { email, name }, authMethod: 'session', userId: user._id };
	const res = response();
	await handlers['/signup'](req, res);
	assert.equal(res.body.redirect_to, '/dashboard');
	assert.equal(req.session.signupDeliveryFailed, true);
	let sent = new Date();
	t.mock.method(User, 'findOneAndUpdate', (filter, update) => {
		assert.equal(filter._id, user._id);
		assert.equal(filter.verification_expires_at.$gt - filter.verification_sent_at.$lte, 60000);
		assert.deepEqual(Object.keys(update.$set), ['verification_sent_at']);
		return query(sent <= filter.verification_sent_at.$lte ? user : null);
	});
	await handlers['/api/v1/signup/resend'](req, res);
	assert.equal(res.statusCode, 429);
	sent = new Date(0);
	await handlers['/api/v1/signup/resend'](req, response());
	assert.equal(req.session.signupDeliveryFailed, false);
	assert.equal(tokens.length, 2);
	assert.equal(tokens[0], tokens[1]);
});

it('denies expired sessions before cleanup, deactivates only unconfirmed signups and permits only those to recover by magic link', async t => {
	const now = new Date();
	const { handlers, user, calls } = routes();
	const cleanup = t.mock.method(User, 'updateMany', async () => {});
	await deactivateExpiredSignups(now);
	const [filter, update] = cleanup.mock.calls[0].arguments;
	assert.deepEqual(filter, { is_active: true, is_verified: false, verification_expires_at: { $lte: now } });
	assert.deepEqual(update.$set, { is_active: false, verification_deactivated: true });
	const lookup = t.mock.method(User, 'findOneAndUpdate', () => query(null));
	assert.deepEqual(await listAccessibleTenantsForUser(user._id, +now), []);
	assert.equal(lookup.mock.callCount(), 0);
	await listAccessibleTenantsForUser(user._id, +user.verification_expires_at);
	assert.equal(+lookup.mock.calls[0].arguments[0].verification_expires_at, +user.verification_expires_at);
	await listAccessibleTenantsForUser(user._id);
	assert.equal(lookup.mock.calls[1].arguments[0].verification_expires_at, null);
	t.mock.method(MagicLink, 'verify', async () => ({ user: user._id, email }));
	t.mock.method(User, 'findById', async (_, fields) => {
		assert.equal(fields, undefined);
		return { ...user, signup_checkout: { plan: 'pro', interval: 'month' } };
	});
	user.is_active = false;
	user.verification_expires_at = now;
	assert.equal(await verifyMagicLink('magic'), null);
	user.verification_deactivated = true;
	user.signup_checkout = { plan: 'team', interval: 'year' };
	t.mock.method(User, 'findOneAndUpdate', (filter, update) => {
		assert.equal(filter.is_verified, false);
		assert.equal(filter.email, email);
		assert.equal(update.$set.is_active, true);
		assert.equal(update.$unset.verification_deactivated, 1);
		return query({ ...user });
	});
	const res = response();
	await handlers['/magic']({ body: { token: 'magic' }, isHosted: true }, res);
	assert.equal(res.location, '/dashboard?trial=started');
	assert.deepEqual(calls, [['trial', { plan: 'team', interval: 'year' }], 'disconnect', 'billing', 'sequence', 'notification', 'welcome']);
});

it('denies sensitive routes before direct session handlers, while leaving workspace routes and existing users alone', async () => {
	const app = Router();
	const entry = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
	runInNewContext(entry.slice(entry.indexOf("app.use(['/oauth/authorize'"), entry.indexOf("app.use((req, res, next) => {\n\tif (hasStreamientDemoSessionEntry")), { app });
	for (const url of ['/api/v1/notes', '/reset-password', '/passkey/register/verify', '/2fa/setup', '/oauth/authorize', '/api/v1/ToKeNs', '/api/v1/team/members', '/api/v1/account/deletion', '/api/v1/mobile/profile', '/api/v1/profile', '/api/v1/projects/abc/git-repos']) {
		for (const pending of [false, true]) {
			const req = { method: 'POST', url, session: pending ? { signupExpiresAt: Date.now() + 86400000 } : {} };
			const result = await new Promise((resolve, reject) => app.handle(req, { status: code => ({ json: () => resolve(code) }), redirect: resolve }, err => err ? reject(err) : resolve('pass')));
			assert.equal(result, pending && url !== '/api/v1/notes' ? (url === '/oauth/authorize' ? '/dashboard' : 403) : 'pass', url);
		}
	}
});

it('refreshes only a confirmed browser session with current plan controls and a replacement socket', async t => {
	const [, guard, loadViewData, handler] = signupSession;
	const req = { path: '/api/v1/signup/session', session: { signupExpiresAt: Date.now() + 1000 }, userId: 'user', tenantId: 'workspace', host_id: 'host', sessionID: 'replacement', memberRole: 'owner', isHosted: true };
	const res = { ...response(), locals: { csrf_token: 'new' }, sendStatus(code) { this.statusCode = code; } };
	const proceed = () => loadViewData(req, res, () => handler(req, res));
	guard({ ...req, authMethod: 'token' }, res, () => assert.fail('Non-browser session accepted'));
	assert.equal(res.statusCode, 403);
	req.authMethod = 'session';
	guard(req, res, () => assert.fail('Loaded controls before confirmation'));
	assert.deepEqual({ ...res.body }, { pending: true });
	delete req.session.signupExpiresAt;
	const owner = { _id: req.userId, is_verified: true, is_active: true };
	const tenant = { owner: req.userId, plan: 'free' };
	t.mock.method(Tenant, 'findOne', () => query(tenant));
	t.mock.method(User, 'findById', () => ({ select: () => owner, then: resolve => resolve(owner) }));
	t.mock.method(Project, 'find', () => ({ sort: () => [{}] }));
	await guard(req, res, proceed);
	assert.equal(res.body.user_id, req.userId);
	assert.equal(res.body.host_id, req.host_id);
	assert.equal(res.body.csrf_token, 'new');
	const claims = JSON.parse(Buffer.from(res.body.socket_token.split('.')[1], 'base64url'));
	assert.equal(claims.sid, publicSessionId(req.sessionID));
	assert.equal(claims.tenantId, req.tenantId);
	assert.equal(res.body.can_create_project, false);
	assert.equal(res.body.billing_action_label, 'Try Pro or Team');
	assert.equal(res.body.billing_action_highlighted, true);
	Object.assign(owner, { subscription_status: 'trialing', trial_source: 'no_card', trial_ends_at: new Date(Date.now() + 86400000), hosted_trial: { plan: 'pro' } });
	await guard(req, res, proceed);
	assert.equal(res.body.can_create_project, true);
	assert.match(res.body.billing_action_label, /^Trial ends in 1 day$/);
	assert.equal(res.body.billing_action_highlighted, true);
	Object.assign(tenant, { limit_projects: 1, project_limit_override: true });
	await guard(req, res, proceed);
	assert.equal(res.body.can_create_project, false);
});

it('refreshes a pending Subscription response restored by Back after confirmation in another tab', async () => {
	const app = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
	const pending = Promise.withResolvers();
	const token = { content: 'old' };
	const retry = { hidden: true };
	const panel = { isConnected: true, querySelector: selector => selector === '.retry-subscription' ? retry : {}, replaceChildren(content) { this.content = content; } };
	const page = { style: {}, querySelectorAll: () => page.innerHTML ? [panel] : [] };
	const nodes = { 'page-content': page, 'resend-verification': { addEventListener() {} }, 'signup-verification': { remove() { delete nodes['signup-verification']; } } };
	let focus, loads = 0;
	const context = {
		__navigation: null, __user_id: 'u', __host_id: 'h', history: { state: { spaIndex: 0 } },
		AbortController, AbortSignal, clearTimeout, setTimeout() {},
		ROUTES: { '/settings/subscription': { partial: '/billing-panel' } },
		isSettingsPath: () => true, addEventListener(name, fn) { if (name === 'focus') focus = fn; }, removeEventListener() {},
		document: {
			getElementById: id => nodes[id], querySelector: selector => selector.endsWith(' time') ? { dateTime: new Date() } : token,
			querySelectorAll: page.querySelectorAll, addEventListener() {}, removeEventListener() {},
		},
		unmountCurrent() {}, syncLayoutForPath() {}, executeScripts() {}, mountCurrent() {}, makeAvatar: { refresh() {} },
		DOMParser: class { parseFromString(html) { return { querySelector: () => ({ querySelector: () => null, cloneNode: () => ({ childNodes: [html] }) }) }; } },
		fetch(url) {
			if (url === '/api/v1/signup/session') return Response.json({ user_id: 'u', host_id: 'h', csrf_token: 'new' });
			if (++loads === 1) return pending.promise;
			return loads === 2 ? new Response('', { status: 503 }) : new Response('Upgrade');
		},
	};
	context.window = context;
	runInNewContext(app.slice(0, app.indexOf('// (pageshow')) + app.slice(app.indexOf('async function navigateTo('), app.indexOf('window.navigateTo = navigateTo;')) + app.slice(app.indexOf("const resend = document.getElementById('resend-verification')"), app.indexOf('if (!isStreamientDemoMode()) initMobileBetaModal()')), context);
	const back = context.navigateTo('/settings/subscription', { popstate: true });
	focus();
	await token.signupRefresh;
	assert.equal(token.content, 'new');
	pending.resolve(new Response('Confirm email'));
	await back;
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(retry.hidden, false);
	await retry.onclick();
	assert.equal(panel.content, 'Upgrade');
	assert.equal(loads, 3);
});

it('keeps the original editor open on confirmation elsewhere and waits for the matching session before saving', async () => {
	const app = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
	const csrf = readFileSync(new URL('../public/js/csrf.js', import.meta.url), 'utf8');
	const token = { content: 'old' };
	const field = { value: 'old' };
	const listeners = {};
	const classes = (...initial) => {
		const values = new Set(initial);
		return { contains: name => values.has(name), toggle: (name, show) => show ? values.add(name) : values.delete(name) };
	};
	const nodes = {
		'signup-verification': { remove() { for (const id of ['signup-verification', 'signup-confirm-pending', 'signup-confirm-expired', 'resend-verification']) delete nodes[id]; } },
		'signup-confirm-pending': {}, 'signup-confirm-expired': { hidden: true }, 'resend-verification': { addEventListener() {} },
		'new-project-btn': { classList: classes('d-none') }, 'project-limit-link': { classList: classes('d-block') },
		'billing-action': { classList: classes('d-none', 'btn-outline-warning') }, 'billing-action-label': { textContent: '' },
	};
	const events = { addEventListener: (name, fn) => { listeners[name] = fn; }, removeEventListener: name => { delete listeners[name]; } };
	const panels = [];
	const document = { ...events, getElementById: id => nodes[id], querySelector: selector => selector === '.modal.show' ? null : selector.endsWith(' time') ? { dateTime: new Date() } : token, querySelectorAll: selector => selector === '.subscription-panel' ? panels : [field] };
	const socket = { auth: {}, connect() { this.connected = true; } };
	const location = { href: 'https://example.test/notes', origin: 'https://example.test' };
	let session = new Response('', { status: 401 });
	const writes = [];
	const late = Promise.withResolvers();
	const billing = Promise.withResolvers();
	let billingRequests = 0;
	const context = {
		...events, document, location, __host_id: 'host', __user_id: 'user', __kkSocket: socket, URL, Headers, Request, clearTimeout, setTimeout() {},
		AbortSignal, ROUTES: { '/settings/subscription': { partial: '/billing-panel' } },
		fetch: async (url, options) => {
			if (url.endsWith('/trash/count')) return late.promise;
			if (url === '/billing-panel') return ++billingRequests === 1 ? billing.promise : new Response('Upgrade');
			if (options.method === 'POST') writes.push(options.headers.get('X-CSRF-Token'));
			return url.endsWith('/signup/session') ? session : new Response('', { status: 401 });
		},
	};
	context.window = context;
	runInNewContext(csrf + '\n' + app.slice(0, app.indexOf('// (pageshow')) + app.slice(app.indexOf("const resend = document.getElementById('resend-verification')"), app.indexOf('if (!isStreamientDemoMode()) initMobileBetaModal()')), context);
	listeners.focus();
	await assert.rejects(token.signupRefresh, { code: 'signup_reauth' });
	assert.equal(nodes['signup-confirm-expired'].hidden, false);
	await assert.rejects(context.api('GET', '/counts'), { code: 'signup_reauth' });
	assert.equal(location.href, 'https://example.test/notes');
	const confirmed = { user_id: 'user', host_id: 'host', csrf_token: 'new', socket_token: 'socket', can_create_project: true, billing_action_label: 'Trial ends in 7 days', billing_action_highlighted: true };
	session = Response.json({ ...confirmed, host_id: 'another' });
	listeners.visibilitychange();
	await assert.rejects(token.signupRefresh, { code: 'signup_reauth' });
	assert.equal(token.content, 'old');
	assert.equal(nodes['new-project-btn'].classList.contains('d-none'), true);
	assert.equal(nodes['billing-action-label'].textContent, '');
	await assert.rejects(context.fetch('/api/v1/notes', { method: 'POST' }), { code: 'signup_reauth' });
	assert.deepEqual(writes, []);
	for (const state of ['page', 'opening', 'closed']) {
		const retry = { hidden: true };
		panels.push({ isConnected: true, closest: () => state !== 'page', retry, querySelector: selector => selector === '.retry-subscription' ? retry : {}, replaceChildren(content) { this.content = content; } });
	}
	const modal = { addEventListener: events.addEventListener, querySelector: () => panels[2] };
	nodes.settingsModal = modal;
	runInNewContext(app.slice(app.indexOf('var __settingsRequestVersion'), app.indexOf('async function openSettingsModal')), context);
	listeners['hide.bs.modal'].call(modal);
	assert.equal(panels[2].inert, true);
	context.DOMParser = class {
		parseFromString(html) { return { querySelector: () => ({ querySelector: () => null, cloneNode: () => ({ childNodes: [html] }) }) }; }
	};
	context.executeScripts = target => { assert.ok(panels.includes(target)); };
	const oldCount = context.api('GET', '/trash/count');
	session = Response.json(confirmed);
	listeners.focus();
	await context.fetch('/api/v1/notes', { method: 'POST' });
	late.resolve(new Response('', { status: 401 }));
	await assert.rejects(oldCount, { code: 'signup_reauth' });
	assert.equal(location.href, 'https://example.test/notes');
	assert.deepEqual(writes, ['new']);
	assert.equal(field.value, 'new');
	assert.equal(socket.connected, true);
	assert.equal(socket.auth.token, 'socket');
	assert.equal(nodes['signup-verification'], undefined);
	assert.equal(nodes['new-project-btn'].classList.contains('d-none'), false);
	assert.equal(nodes['project-limit-link'].classList.contains('d-none'), true);
	assert.equal(nodes['project-limit-link'].classList.contains('d-block'), false);
	assert.equal(nodes['billing-action'].classList.contains('btn-warning'), true);
	assert.equal(nodes['billing-action'].classList.contains('d-none'), false);
	assert.equal(nodes['billing-action-label'].textContent, 'Trial ends in 7 days');
	assert.equal(listeners.focus, undefined);
	assert.equal(billingRequests, 1);
	billing.resolve(new Response('', { status: 503 }));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(panels.map(panel => panel.retry.hidden), [false, false, true]);
	await panels[1].retry.onclick();
	assert.equal(billingRequests, 2);
	assert.deepEqual(panels.map(panel => panel.content), ['Upgrade', 'Upgrade', undefined]);
	await context.api('GET', '/counts');
	assert.equal(location.href, '/login');
});

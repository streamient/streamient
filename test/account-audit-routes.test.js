import { items, price } from './helpers/billing-prices.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Execute the registered handlers with deterministic service doubles, without Stripe or MongoDB.
function handler(file, start, end, dependencies) {
	let route;
	const source = readFileSync(new URL(`../routes/${file}`, import.meta.url), 'utf8');
	const code = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))).replace("await import('../modules/stripe.js')", 'await importStripe()');
	new Function('router', ...Object.keys(dependencies), code)({ get: (path, fn) => { route = fn; }, post: (path, fn) => { route = fn; } }, ...Object.values(dependencies));
	return route;
}
function response() {
	return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, redirect(value) { this.location = value; return this; }, clearCookie(value) { this.cleared = value; }, send(value) { this.body = value; return this; }, format(types) { return types[this.html ? 'html' : 'json'](); } };
}
const log = { error() {} };

test('only the paid Streamient checkout for this host owner can upgrade from the return page or webhook', async (t) => {
	const { default: router } = await import('../routes/billing.js');
	const { default: config } = await import('../config.js');
	const { default: mongoose } = await import('../model/mongoose.js');
	const { User } = await import('../model/user.js');
	const { Tenant } = await import('../modules/tenancy.js');
	const { getStripe } = await import('../modules/stripe.js');
	const { handleWebhook } = await import('../services/billing_service.js');
	const { mockTenantWork } = await import('./helpers/tenant-work.js');
	const original = { ...config.stripe };
	const restore = mockTenantWork();
	t.after(() => { t.mock.restoreAll(); restore(); Object.assign(config.stripe, original); });
	Object.assign(config.stripe, { secretKey: 'sk_test_fixture', freePriceId: 'free', proPriceId: 'paid' });
	const stripe = getStripe();
	const owner = { _id: 'owner', host_id: 'host', stripe_customer_id: 'cus_owner', stripe_free_subscription_id: 'sub_free', subscription_status: 'active' };
	const checkout = { status: 'complete', mode: 'subscription', payment_status: 'paid', metadata: { streamient_user_id: 'owner', host_id: 'host' }, customer: 'cus_owner', subscription: 'sub_owner' };
	const subscription = { id: 'sub_owner', customer: 'cus_owner', status: 'active', items: items() };
	const route = router.stack.find(layer => layer.route?.path === '/billing/success').route.stack[0].handle;
	let change;
	let type;
	const result = { select() { return this; }, lean: async () => owner };
	t.mock.method(User, 'findById', () => result);
	t.mock.method(User, 'findOne', () => result);
	t.mock.method(mongoose.connection, 'startSession', async () => ({ withTransaction: fn => fn(), endSession: async () => {} }));
	const apply = t.mock.method(User, 'findOneAndUpdate', () => result);
	const publish = t.mock.method(Tenant, 'updateOne', async () => ({ matchedCount: 1 }));
	t.mock.method(User, 'updateOne', async () => ({}));
	t.mock.method(stripe.checkout.sessions, 'retrieve', async () => ({ ...checkout, ...change.checkout }));
	t.mock.method(stripe.subscriptions, 'retrieve', async id => id === 'sub_free'
		? { id, customer: owner.stripe_customer_id, items: items(price('free', 0)) }
		: { ...subscription, ...change.subscription });
	const cancel = t.mock.method(stripe.subscriptions, 'cancel', async () => {});
	t.mock.method(stripe.webhooks, 'constructEvent', () => ({ type, data: { object: { ...checkout, ...change.checkout } } }));
	for (change of [
		{},
		{ checkout: { metadata: { streamient_user_id: 'foreign' } } },
		{ checkout: { metadata: { streamient_user_id: 'owner', host_id: 'foreign' } } },
		{ checkout: { customer: 'cus_foreign' } },
		{ checkout: { customer: null } },
		{ checkout: { status: 'open' } },
		{ checkout: { payment_status: 'unpaid' } },
		{ checkout: { mode: 'payment' } },
		{ checkout: { subscription: null } },
		{ subscription: { id: 'sub_foreign' } },
		{ subscription: { customer: 'cus_foreign' } },
		{ subscription: { customer: null } },
		{ subscription: { status: 'incomplete' } },
		{ subscription: { items: { data: [{ price: { id: 'another' } }] } } },
		{ subscription: { metadata: { host_id: 'foreign' } } },
	]) {
		const res = response();
		await route({ billingUser: owner, query: { session_id: 'cs_test' } }, res);
		assert.equal(res.location, '/dashboard');
		for (type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded']) await handleWebhook('', 'sig');
		const count = Object.keys(change).length ? 0 : 3;
		for (const call of [apply, publish, cancel]) {
			assert.equal(call.mock.callCount(), count, JSON.stringify(change));
			if (call === cancel && count) assert.ok(call.mock.calls.every(c => c.arguments[0] === 'sub_free'));
			call.mock.resetCalls();
		}
	}
	// The browser may close while Stripe is still processing a delayed payment.
	change = { checkout: { payment_status: 'unpaid' } };
	type = 'checkout.session.completed';
	await handleWebhook('', 'sig');
	assert.equal(apply.mock.callCount(), 0);
	assert.equal(cancel.mock.callCount(), 0);
	change = {};
	type = 'checkout.session.async_payment_succeeded';
	await handleWebhook('', 'sig');
	assert.equal(publish.mock.callCount(), 1);
	assert.equal(publish.mock.calls[0].arguments[1][0].$set.plan, 'pro');
	assert.equal(cancel.mock.callCount(), 1);
});

test('2FA setup cannot replace a secret enabled between lookup and update', async () => {
	for (const enabled of [false, true]) {
		const stored = { enabled: false, secret: 'original' };
		const route = handler('auth.js', "router.post('/2fa/setup'", "router.post('/2fa/confirm'", {
			User: {
				findById: () => ({ select: () => ({ lean: async () => { stored.enabled = enabled; return { email: 'me@example.com' }; } }) }),
				updateOne: async (filter, update) => {
					assert.deepEqual(filter, { _id: 'me', totp_enabled: { $ne: true } });
					if (stored.enabled) return { matchedCount: 0 };
					stored.secret = update.$set.totp_secret;
					return { matchedCount: 1 };
				},
			}, generateSecret: () => 'new-secret', generateURI: () => 'otpauth', log,
		});
		const res = response();
		await route({ session: { userId: 'me' } }, res);
		assert.equal(stored.secret, enabled ? 'original' : 'new-secret');
		assert.equal(res.statusCode, enabled ? 409 : 200);
		assert.equal(res.body.secret, enabled ? undefined : 'new-secret');
	}
});

test('logout marks the current SID and disconnects its sockets before destroying it, for HTML and JSON', async () => {
	for (const html of [false, true]) for (const failure of [null, 'marker', 'disconnect', 'destroy']) {
		const calls = [];
		const route = handler('auth.js', "router.post('/logout'", '// ---- Render auth pages', {
			revokeCurrentUserSession: async (sid) => { calls.push('marker'); assert.equal(sid, 'current'); if (failure === 'marker') throw Error('write failed'); },
			publicSessionId: (sid) => `public:${sid}`,
			disconnectSessionSockets: async (ids) => { calls.push('disconnect'); assert.deepEqual(ids, ['public:current']); if (failure === 'disconnect') throw Error('disconnect failed'); }, log,
		});
		const req = { sessionID: 'current', accepts: () => html, session: { destroy: (done) => { calls.push('destroy'); done(failure === 'destroy' ? Error('destroy failed') : null); } } };
		const res = response();
		res.html = html;
		await route(req, res);
		assert.deepEqual(calls, failure === 'marker' ? ['marker'] : failure === 'disconnect' ? ['marker', 'disconnect'] : ['marker', 'disconnect', 'destroy']);
		assert.equal(res.statusCode, failure ? 500 : 200);
		assert.equal(res.cleared, failure ? undefined : 'connect.sid');
		if (!failure) assert.equal(html ? res.location : res.body.message, html ? '/login' : 'Logged out');
	}
});

test('TOTP confirmation only enables the exact secret that was verified', async () => {
	for (const concurrentSetup of [false, true]) {
		let currentSecret = 'verified-secret';
		let enabled = false;
		const route = handler('auth.js', "router.post('/2fa/confirm'", "// ---- Magic Link ----", {
			queryForSave: (value) => value,
			User: {
				findById: () => ({ select: async () => ({ totp_secret: 'verified-secret' }) }),
				updateOne: async (filter) => {
					assert.equal(filter.totp_enabled.$ne, true);
					assert.equal(filter.totp_secret, 'verified-secret');
					if (filter.totp_secret !== currentSecret) return { matchedCount: 0 };
					enabled = true;
					return { matchedCount: 1 };
				},
			},
			verifySync: ({ secret }) => { assert.equal(secret, 'verified-secret'); if (concurrentSetup) currentSecret = 'unverified-replacement'; return { valid: true }; }, log,
		});
		const res = response();
		await route({ session: { userId: 'me' }, body: { code: '123456' } }, res);
		assert.equal(enabled, !concurrentSetup);
		assert.equal(res.statusCode, concurrentSetup ? 409 : 200);
	}
});

test('pending signup cleanup failure after commit still sends notifications and signs the owner in', async () => {
	const calls = [];
	const route = handler('auth.js', 'async function cleanupPendingSignups', '// ---- Login ----', {
		asString: String, signupLimiter: null, requireAuth: null, regenerateSession: async () => {}, initializeSignupBilling: async () => calls.push('billing'),
		PendingSignup: {
			findOne: async () => ({ _id: 'signup', email: 'owner@example.com' }),
			deleteMany: async () => { calls.push('cleanup'); throw new Error('cleanup failed'); },
		},
		User: { findOne: () => ({ lean: async () => null }) },
		provisionSignupAccount: async () => { calls.push('commit'); return { user: { _id: 'user', tenant: 'tenant', host_id: 'host' }, tenant: { _id: 'tenant', host_id: 'host' } }; },
		ensureCollections: async () => {},
		enqueueHelpmonksSignupSequence: async () => calls.push('sequence'),
		sendSignupNotificationEmail: async () => calls.push('notification'),
		sendWelcomeEmail: async () => calls.push('welcome'),
		hydrateSessionForUser: async () => calls.push('session'),
		recordSuccessfulLogin: async () => calls.push('login'),
		log: { ...log, warn() {} },
	});
	const res = response();
	await route({ body: { token: 'token' }, isHosted: true }, res);
	assert.equal(res.location, '/dashboard');
	assert.deepEqual(calls, ['commit', 'session', 'login', 'cleanup', 'billing', 'sequence', 'notification', 'welcome']);
});

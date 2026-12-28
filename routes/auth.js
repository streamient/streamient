import { confirmEmailChange } from '../services/profile_email_service.js';
import config from '../config.js';
import csrfProtection from '../middleware/csrf.js';
import { Tenant } from '../modules/tenancy.js';
import { previewAccountDeletion, requestAccountDeletion, pruneDeletedAccountSession } from '../services/account_cleanup_service.js';
import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { generateSecret, verifySync, generateURI } from 'otplib';
import mongoose, { queryForSave } from '../model/mongoose.js';
import { User, compareUserPassword, toSafeUser } from '../model/user.js';
import { applyTenantContextToSession, initializeSessionTenant } from '../modules/tenancy.js';
import { ensureCollections } from '../modules/typesense.js';
import { generateToken, requireAuth } from '../middleware/auth.js';
import { createAuthAttemptLimiter, getClientIp } from '../middleware/rate_limit.js';
import { sendVerificationEmail, sendPasswordResetEmail, sendWelcomeEmail, sendSignupNotificationEmail, wasEmailAccepted } from '../services/email_service.js';
import { lifetimeCode, validateLifetimeSignup } from '../services/lifetime_service.js';
import { checkoutSelection, startHostedTrial } from '../services/subscription_access_service.js';
import { sendMagicLink, isMagicLinkValid, verifyMagicLink } from '../services/magic_link_service.js';
import * as passkeyService from '../services/passkey_service.js';
import { provisionSignupAccount, initializeSignupBilling } from '../services/account_provisioning_service.js';
import { enqueueHelpmonksSignupSequence } from '../services/helpmonks_signup_sequence_service.js';
import { createLogger } from '../modules/logger.js';
import { publicSessionId, revokeCurrentUserSession } from '../services/user_session_service.js';
import { disconnectMemberSockets, disconnectSessionSockets } from '../modules/socket.js';

const log = createLogger('auth');

import { PendingSignup } from '../model/pending_signup.js';
import { isSysadminCredentials, requireSysadmin } from '../middleware/sysadmin.js';

const router = Router();
const signupLimiter = createAuthAttemptLimiter('auth-signup', { account: () => '' });
const loginLimiter = createAuthAttemptLimiter('auth-login', { view: 'auth/login' });
const twoFactorLimiter = createAuthAttemptLimiter('auth-2fa', { account: (req) => req.session?.pending2FA?.userId });
const MAX_2FA_FAILURES = 5;

// JSON bodies accept objects; only plain strings may reach Mongo filters.
const asString = (value) => typeof value === 'string' ? value : '';

async function deletionActor(req) {
	const hosted = req.isHosted === undefined ? config.isHosted : req.isHosted;
	if (!hosted || !req.session?.userId || req.session.impersonating || req.headers.authorization) throw Object.assign(new Error('Account deletion requires the owner’s browser session'), { status: 403 });
	const hostId = String(req.query.host_id || '');
	if (!/^[a-f\d]{24}$/i.test(hostId) || hostId !== String(req.session.host_id || '')) throw Object.assign(new Error('Select the account to delete'), { status: 403 });
	if (req.whiteLabelHostId && req.whiteLabelHostId !== hostId) throw Object.assign(new Error('Account context does not match this domain'), { status: 403 });
	const tenant = await Tenant.findOne({ host_id: hostId, _id: req.session.tenantId, owner: req.session.userId }).lean();
	if (!tenant) throw Object.assign(new Error('Only the account owner can delete this account'), { status: 403 });
	return { tenant, actor: { userId: String(req.session.userId) } };
}

router.get('/api/v1/account/deletion', async (req, res) => {
	try {
		const { tenant, actor } = await deletionActor(req);
		const preview = await previewAccountDeletion(tenant.host_id, actor);
		const token = crypto.randomBytes(32).toString('hex');
		req.session.accountDeletionConfirmation = { host_id: tenant.host_id, token, expires_at: Date.now() + 10 * 60 * 1000 };
		res.set('Cache-Control', 'no-store');
		return res.json({ ...preview, confirmation_token: token });
	} catch (error) { return res.status(error.status || 503).json({ error: error.status ? error.message : 'Unable to verify account deletion. Please try again.', code: error.code || 'deletion_unavailable' }); }
});

router.post('/api/v1/account/deletion', csrfProtection, async (req, res) => {
	try {
		const { tenant, actor } = await deletionActor(req);
		const confirmation = req.session.accountDeletionConfirmation;
		if (!confirmation || confirmation.host_id !== tenant.host_id || confirmation.expires_at < Date.now() || typeof req.body.confirmation_token !== 'string' || req.body.confirmation_token !== confirmation.token) return res.status(403).json({ error: 'Deletion confirmation expired. Please try again.' });
		const result = await requestAccountDeletion(tenant.host_id, actor, req.body.confirmation);
		const user = await User.findById(actor.userId).select('is_active').lean();
		const destination = await pruneDeletedAccountSession(req.session, tenant, user?.is_active !== false && user ? [] : [actor.userId]);
		const redirectTo = destination ? '/dashboard' : '/login';
		if (!destination) return req.session.destroy(() => { res.clearCookie('connect.sid'); res.status(202).json({ ...result, redirect_to: redirectTo }); });
		return req.session.save(() => res.status(202).json({ ...result, redirect_to: redirectTo }));
	} catch (error) { return res.status(error.status || 503).json({ error: error.status ? error.message : 'Unable to request account deletion. Please try again.', code: error.code || 'deletion_unavailable' }); }
});


async function hydrateSessionForUser(req, user, preferredTenantId = null, preferredHostId = null) {
	if (req.session.signupExpiresAt) await regenerateSession(req);
	req.session.userId = user._id.toString();
	const targetHostId = req.whiteLabelHostId || preferredHostId || user.host_id || null;
	const targetTenantId = req.whiteLabelHostId ? null : (preferredTenantId || user.tenant?.toString() || null);
	const context = await initializeSessionTenant(
		req.session,
		user._id.toString(),
		targetTenantId,
		targetHostId,
	);
	if (req.whiteLabelHostId && context?.activeTenant?.host_id !== req.whiteLabelHostId) {
		delete req.session.userId;
		delete req.session.lastLoginRecordedAt;
		applyTenantContextToSession(req.session, null);
		return {
			activeTenant: null,
			accessibleTenants: context?.accessibleTenants || [],
		};
	}
	return context;
}

async function recordSuccessfulLogin(req, userOrId) {
	const userId = typeof userOrId === 'object' ? userOrId._id : userOrId;
	const timestamp = new Date();
	if (req.session) {
		req.session.lastLoginRecordedAt = timestamp.toISOString();
		req.session.userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
		req.session.ip = getClientIp(req);
	}
	await User.findByIdAndUpdate(userId, { $set: { last_login: timestamp } });
	return timestamp;
}

function peekPostAuthRedirect(req, fallback = '/dashboard') {
	return req.session?.oauthLoginReturnTo || fallback;
}

function consumePostAuthRedirect(req, fallback = '/dashboard') {
	const redirectTo = peekPostAuthRedirect(req, fallback);
	if (req.session?.oauthLoginReturnTo) {
		delete req.session.oauthLoginReturnTo;
	}
	return redirectTo;
}

// Email links use the configured app URL or the tenant's stored verified domain, never raw Host headers.
function getRequestBaseUrl(req) {
	const domain = req.whiteLabelHostId && req.whiteLabel?.dns_name_custom;
	return domain ? `https://${domain}` : config.appUrl;
}

// ---- Registration ----

async function regenerateSession(req) {
	await new Promise((resolve, reject) => req.session.regenerate((err) => err ? reject(err) : resolve()));
}

// Every pending link also has a TTL. Cleanup must never undo a successful delivery or sign-in.
async function cleanupPendingSignups(filter) {
	try {
		await PendingSignup.deleteMany(filter);
	} catch (err) {
		log.warn({ err }, 'Pending signup cleanup deferred to expiry');
	}
}

// Bind the link to this address. A resend keeps the same secret and deadline.
function confirmationToken(user) {
	return user._id + '.' + crypto.createHmac('sha256', user.verification_token).update(user.email).digest('hex');
}

async function deliverConfirmation(user) {
	try {
		const delivery = await sendVerificationEmail(user.email, confirmationToken(user), user.name);
		if (wasEmailAccepted(delivery)) return true;
	} catch (err) {
		log.warn({ err, user_id: user._id }, 'Signup verification delivery failed');
	}
	return false;
}

function prepareSignupSearch(tenant) {
	ensureCollections(tenant.host_id).catch((err) => log.warn({ err, host_id: tenant.host_id }, 'Typesense collection setup deferred'));
}

function signupSelection(input, isHosted) {
	if (!isHosted) return;
	if (input.interval !== 'lifetime') return checkoutSelection(input);
	if (!config.isHosted || !['pro', 'team'].includes(input.plan)) return;
	return { plan: input.plan, interval: 'lifetime', code: lifetimeCode(input.code) };
}

router.post('/signup', signupLimiter, async (req, res) => {
	try {
		if (process.env.ENABLE_SIGNUP !== 'true' || req.whiteLabelHostId) return res.status(403).json({ error: 'Sign up is disabled.' });
		const email = asString(req.body.email).trim().toLowerCase();
		const name = asString(req.body.name).trim();
		if (!name || name.length > 200 || email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
			return res.status(400).json({ error: 'Enter your name and a valid email address.' });
		}

		const signupCheckout = signupSelection(req.body, req.isHosted);
		if (signupCheckout?.interval === 'lifetime' && req.body.code === undefined && req.session?.lifetimeSignup?.plan === signupCheckout.plan) signupCheckout.code = req.session.lifetimeSignup.code;
		if (signupCheckout?.interval === 'lifetime') await validateLifetimeSignup(signupCheckout);
		const session = req.session;
		if (req.isHosted && (signupCheckout || req.body.plan === 'free') && session?.signupExpiresAt && session.userId && session.host_id && session.memberRole === 'owner' && !session.impersonating) {
			const result = await User.updateOne({
				_id: session.userId, host_id: session.host_id, email, is_active: true, is_verified: false, verification_expires_at: { $gt: new Date() },
			}, signupCheckout ? { $set: { signup_checkout: signupCheckout } } : { $unset: { signup_checkout: 1 } });
			if (result.matchedCount) return res.json({ redirect_to: '/dashboard' });
		}
		const { user, tenant } = await provisionSignupAccount({ name, email }, { verificationToken: crypto.randomBytes(32).toString('hex'), signupCheckout, isHosted: req.isHosted });
		prepareSignupSearch(tenant);
		await regenerateSession(req);
		req.session.userId = user._id.toString();
		req.session.signupExpiresAt = user.verification_expires_at.getTime();
		applyTenantContextToSession(req.session, { tenantId: tenant._id.toString(), host_id: tenant.host_id, role: 'owner' });
		await recordSuccessfulLogin(req, user);
		req.session.signupDeliveryFailed = !await deliverConfirmation(user);
		return res.json({ redirect_to: '/dashboard' });
	} catch (err) {
		if (err.code === 'lifetime_unavailable') return res.status(err.status).json({ error: err.message, code: err.code });
		if (err.code === 'ACCOUNT_EMAIL_EXISTS') return res.status(409).json({ error: 'This email is registered. Sign in with a magic link.' });
		log.error({ err }, 'Registration error');
		res.status(500).json({ error: 'Registration failed' });
	}
});

router.post('/api/v1/signup/resend', requireAuth, async (req, res) => {
	if (!req.session.signupExpiresAt || req.authMethod !== 'session') return res.status(403).json({ error: 'Sign in with a magic link to confirm your email.' });
	const now = new Date();
	const user = await User.findOneAndUpdate({
		_id: req.userId, is_active: true, is_verified: false,
		verification_expires_at: { $gt: now }, verification_sent_at: { $lte: new Date(now.getTime() - 60000) },
	}, { $set: { verification_sent_at: now } }, { new: true }).select('+verification_token').lean();
	if (!user) return res.status(429).json({ error: 'Wait a minute between confirmation emails.' });
	req.session.signupDeliveryFailed = !await deliverConfirmation(user);
	if (req.session.signupDeliveryFailed) return res.status(503).json({ error: 'We could not confirm delivery. Try again in a minute or sign in with a magic link.' });
	res.json({ message: 'Confirmation email sent' });
});

// Legacy pending signups used a bare token. GET must never consume either link.
async function findConfirmation(token) {
	const match = /^([a-f0-9]{24})\.[a-f0-9]{64}$/.exec(token);
	if (!match) return PendingSignup.findOne({ token, expires_at: { $gt: new Date() } });
	const user = await User.findOne({ _id: match[1], is_active: true, is_verified: false, verification_expires_at: { $gt: new Date() } }).select('+verification_token').lean();
	if (!user?.verification_token || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(confirmationToken(user)))) return null;
	return user;
}

router.get('/verify', async (req, res) => {
	res.set('Referrer-Policy', 'no-referrer');
	try {
		const token = asString(req.query.token);
		if (!token || !await findConfirmation(token)) return res.render('auth/verify', { error: 'This link has expired or was already used.' });
		res.render('auth/verify', { token });
	} catch (err) {
		log.error({ err }, 'Verification page error');
		res.render('auth/verify', { error: 'Something went wrong. Please try again.' });
	}
});

router.post('/verify', async (req, res) => {
	try {
		const token = asString(req.body.token);
		if (!token) return res.render('auth/verify', { error: 'Token required' });
		const pending = await findConfirmation(token);
		if (!pending) return res.render('auth/verify', { error: 'This link has expired or was already used.' });

		const existing = pending.verification_token ? pending : await User.findOne({ email: pending.email }, 'verification_expires_at').lean();
		if (existing) {
			if (!existing.verification_expires_at) return res.redirect('/login?already_verified=true');
			const filter = { _id: existing._id, email: pending.email, is_active: true, verification_expires_at: { $gt: new Date() } };
			if (pending.verification_token) filter.verification_token = pending.verification_token;
			const confirmed = await confirmSignup(filter, req.isHosted);
			if (!confirmed) return res.render('auth/verify', { error: 'This link has expired or was already used.' });
			return res.redirect(await completeSignup(req, confirmed.user, confirmed.trial, confirmed.lifetime));
		}
		const account = await provisionSignupAccount(pending, { isHosted: req.isHosted });
		prepareSignupSearch(account.tenant);
		res.redirect(await completeSignup(req, account.user));
	} catch (err) {
		log.error({ err }, 'Verification error');
		res.render('auth/verify', { error: 'Verification failed. Please sign in with a magic link.' });
	}
});

async function confirmSignup(filter, isHosted) {
	const confirm = async (session) => {
		const unset = { verification_token: 1, verification_expires_at: 1, verification_sent_at: 1, verification_deactivated: 1, signup_checkout: 1 };
		const verified = { is_verified: true, is_active: true };
		// Only the verification write can consume the latest selection.
		const user = await User.findOneAndUpdate({ ...filter, is_verified: false }, { $set: verified, $unset: unset }, { returnDocument: 'before', session }).select('+signup_checkout').lean();
		if (!user) return null;
		const lifetime = isHosted && user.signup_checkout?.interval === 'lifetime' ? user.signup_checkout : null;
		const trial = !lifetime && user.signup_checkout && await startHostedTrial({ host_id: user.host_id, owner: user._id, selection: user.signup_checkout, isHosted }, session);
		for (const key of Object.keys(unset)) delete user[key];
		return { user: Object.assign(user, verified), trial, lifetime };
	};
	const confirmed = isHosted ? await mongoose.connection.transaction(confirm) : await confirm();
	if (confirmed) await disconnectMemberSockets(confirmed.user.host_id, confirmed.user._id).catch((err) => log.warn({ err }, 'Signup socket disconnect failed'));
	return confirmed;
}

async function completeSignup(req, user, trial, lifetime) {
	const tenant = { _id: user.tenant, host_id: user.host_id };
	await regenerateSession(req);
	await hydrateSessionForUser(req, user, tenant._id.toString(), tenant.host_id);
	await recordSuccessfulLogin(req, user);
	await cleanupPendingSignups({ email: user.email });
	if (req.isHosted) {
		await initializeSignupBilling(user, tenant);
		try {
			await enqueueHelpmonksSignupSequence(user, tenant);
		} catch (err) {
			log.error({ err, user_id: user._id.toString(), host_id: tenant.host_id }, 'Helpmonks signup sequence enqueue failed');
		}
		try {
			await sendSignupNotificationEmail({ email: user.email, name: user.name, hostId: tenant.host_id });
		} catch (err) {
			log.warn({ err, host_id: tenant.host_id }, 'Signup notification email failed');
		}
	}
	sendWelcomeEmail(user.email, user.name).catch((err) => log.warn({ err }, 'Welcome email failed'));
	if (lifetime && req.session.host_id === tenant.host_id) return '/settings/subscription?' + new URLSearchParams({ plan: lifetime.plan, interval: 'lifetime', ...(lifetime.code && { code: lifetime.code }) });
	if (trial && req.session.host_id === tenant.host_id) {
		if (trial === 'started') return '/dashboard?trial=started';
		if (trial === 'oversized') return '/settings/subscription?trial=oversized';
	}
	return '/dashboard';
}

// ---- Login ----

router.post('/login', loginLimiter, async (req, res) => {
	try {
		const email = asString(req.body.email);
		const password = asString(req.body.password);
		if (!email || !password) {
			return res.status(400).json({ error: 'email and password required' });
		}

		// ---- Sysadmin check (env-var based, no DB record) ----
		if (isSysadminCredentials(email, password)) {
			await regenerateSession(req);
			req.session.isSysadmin = true;
			if (req.is('application/x-www-form-urlencoded')) return res.redirect('/sysadmin');
			return res.json({ isSysadmin: true });
		}

		const user = await User.findOne({ email, is_active: true, verification_expires_at: null }).select('+password +totp_secret');
		if (!user || !(await compareUserPassword(user, password))) {
			if (req.is('application/x-www-form-urlencoded')) return res.render('auth/login', { error: 'Invalid credentials', oauth_continue: !!req.session?.oauthLoginReturnTo, redirect_to: peekPostAuthRedirect(req) });
			return res.status(401).json({ error: 'Invalid credentials' });
		}

		// Check if 2FA is required
		if (user.totp_enabled) {
			const tempToken = crypto.randomBytes(32).toString('hex');
			req.session.pending2FA = { userId: user._id.toString(), token: tempToken };
			if (req.is('application/x-www-form-urlencoded')) return res.render('auth/2fa', { tempToken });
			return res.json({ requires2FA: true, tempToken });
		}

		// Set session
		const tenantContext = await hydrateSessionForUser(req, user);
		if (!tenantContext?.activeTenant) {
			if (req.is('application/x-www-form-urlencoded')) return res.render('auth/login', { error: 'Your account does not have access to any active teams yet.', oauth_continue: !!req.session?.oauthLoginReturnTo, redirect_to: peekPostAuthRedirect(req) });
			return res.status(403).json({ error: 'No active account access found' });
		}

		// Track last login
		await recordSuccessfulLogin(req, user);

		if (req.is('application/x-www-form-urlencoded')) return res.redirect(consumePostAuthRedirect(req));

		res.json({
			user: toSafeUser(user),
			token: generateToken(user._id.toString(), tenantContext.activeTenant.host_id, tenantContext.activeTenant.tenantId),
			redirect_to: consumePostAuthRedirect(req),
		});
	} catch (err) {
		log.error({ err, email: req.body?.email }, 'Login error');
		res.status(500).json({ error: 'Login failed' });
	}
});

// ---- Password Reset (generate random password, show to user) ----

router.post('/reset-password', async (req, res) => {
	try {
		if (!req.session?.userId) return res.status(401).json({ error: 'Not authenticated' });

		const user = await queryForSave(User.findById(req.session.userId).select('+password'));
		if (!user) return res.status(404).json({ error: 'User not found' });

		const newPassword = crypto.randomBytes(16).toString('base64url');
		user.password = newPassword;
		await user.save();

		res.json({ password: newPassword });
	} catch (err) {
		log.error({ err, user_id: req.session?.userId }, 'Password reset error');
		res.status(500).json({ error: 'Password reset failed' });
	}
});

// ---- Forgot Password (public, unauthenticated) ----

router.post('/forgot-password', async (req, res) => {
	try {
		const email = asString(req.body.email);
		if (!email) return res.status(400).json({ error: 'email is required' });

		const user = await User.findOne({ email, is_active: true, verification_expires_at: null }).select('_id password_reset_token').lean();
		// Keep the public response independent of account existence and mail delivery.
		res.json({ message: 'If an account exists with that email, a password reset link has been sent.' });
		if (!user) return;
		const resetToken = crypto.randomBytes(32).toString('hex');
		const delivery = await sendPasswordResetEmail(email, resetToken, getRequestBaseUrl(req));
		if (!wasEmailAccepted(delivery)) throw new Error('Password reset email was not accepted');
		// A concurrent reset may already have consumed or replaced the previous link.
		await User.updateOne({ _id: user._id, email, is_active: true, password_reset_token: user.password_reset_token ?? null }, { $set: { password_reset_token: resetToken, password_reset_expires: new Date(Date.now() + 60 * 60 * 1000) } });
	} catch (err) {
		log.error({ err, email: req.body?.email }, 'Forgot password error');
		if (!res.headersSent) res.status(500).json({ error: 'Failed to send reset email' });
	}
});

router.get('/reset-password', async (req, res) => {
	try {
		const token = asString(req.query.token);
		if (!token) return res.redirect('/forgot-password');

		const user = await User.findOne({
			password_reset_token: token,
			password_reset_expires: { $gt: new Date() },
		}).select('+password_reset_token +password_reset_expires');

		if (!user) {
			return res.render('auth/reset_password', { error: 'Invalid or expired reset link.' });
		}

		// Generate and show the new random password (user must click Continue)
		const newPassword = crypto.randomBytes(16).toString('base64url');

		// Store temporarily — will be applied on confirm
		req.session.pendingReset = {
			userId: user._id.toString(),
			token,
			newPassword,
		};

		res.render('auth/reset_password', { password: newPassword, token });
	} catch (err) {
		log.error({ err }, 'Reset password page error');
		res.render('auth/reset_password', { error: 'Something went wrong. Please try again.' });
	}
});

router.post('/reset-password/confirm', async (req, res) => {
	try {
		const token = asString(req.body.token);
		const pending = req.session.pendingReset;

		if (!pending || pending.token !== token) {
			return res.render('auth/reset_password', { error: 'Invalid reset session. Please request a new link.' });
		}

		// Query updates bypass the User save hook, so hash before consuming the token.
		const password = await bcrypt.hash(pending.newPassword, 12);
		const result = await User.updateOne({ _id: pending.userId, password_reset_token: token, password_reset_expires: { $gt: new Date() } }, { $set: { password }, $unset: { password_reset_token: '', password_reset_expires: '' } });
		if (!result.matchedCount) {
			return res.render('auth/reset_password', { error: 'Reset link has expired.' });
		}

		delete req.session.pendingReset;
		res.redirect('/login?reset=true');
	} catch (err) {
		log.error({ err }, 'Reset password confirm error');
		res.render('auth/reset_password', { error: 'Password reset failed. Please try again.' });
	}
});

// ---- 2FA Verify ----

router.post('/2fa/verify', twoFactorLimiter, async (req, res) => {
	try {
		const code = asString(req.body.code);
		const tempToken = asString(req.body.tempToken);
		const pending = req.session.pending2FA;

		if (!pending || !tempToken || pending.token !== tempToken) {
			return res.status(401).json({ error: 'Invalid 2FA session' });
		}

		const user = await User.findById(pending.userId).select('+totp_secret');
		if (!user || user.verification_expires_at || user.is_active === false) return res.status(401).json({ error: 'User not found' });

		// Malformed codes make verifySync throw; count them as failures instead of a 500.
		const valid = /^\d{6}$/.test(code) && Boolean(user.totp_secret) && verifySync({ token: code, secret: user.totp_secret }).valid;
		if (!valid) {
			pending.failures = (pending.failures || 0) + 1;
			if (pending.failures < MAX_2FA_FAILURES) return res.status(401).json({ error: 'Invalid 2FA code' });
			delete req.session.pending2FA;
			return res.status(401).json({ error: 'Too many invalid codes. Please sign in again.' });
		}

		delete req.session.pending2FA;
		const tenantContext = await hydrateSessionForUser(req, user);
		if (!tenantContext?.activeTenant) {
			return res.status(403).json({ error: 'No active account access found' });
		}
		await recordSuccessfulLogin(req, user);

		res.json({
			user: toSafeUser(user),
			token: generateToken(user._id.toString(), tenantContext.activeTenant.host_id, tenantContext.activeTenant.tenantId),
			redirect_to: consumePostAuthRedirect(req),
		});
	} catch (err) {
		log.error({ err }, '2FA error');
		res.status(500).json({ error: '2FA verification failed' });
	}
});

// ---- 2FA Setup ----

router.post('/2fa/setup', async (req, res) => {
	try {
		if (!req.session?.userId) return res.status(401).json({ error: 'Not authenticated' });

		const user = await User.findById(req.session.userId).select('email').lean();
		if (!user) return res.status(404).json({ error: 'User not found' });

		const secret = generateSecret();
		const otpauth = generateURI({ issuer: 'Streamient', label: user.email, secret });

		const result = await User.updateOne({ _id: req.session.userId, totp_enabled: { $ne: true } }, { $set: { totp_secret: secret } });
		if (!result.matchedCount) return res.status(409).json({ error: '2FA is already enabled or the user is no longer available' });

		res.json({ secret, otpauth });
	} catch (err) {
		log.error({ err, user_id: req.session?.userId }, '2FA setup error');
		res.status(500).json({ error: '2FA setup failed' });
	}
});

router.post('/2fa/confirm', async (req, res) => {
	try {
		if (!req.session?.userId) return res.status(401).json({ error: 'Not authenticated' });

		const { code } = req.body;
		const user = await queryForSave(User.findById(req.session.userId).select('+totp_secret'));
		if (!user) return res.status(404).json({ error: 'User not found' });

		const result = verifySync({ token: code, secret: user.totp_secret });
		if (!result.valid) return res.status(400).json({ error: 'Invalid code — try again' });

		const enabled = await User.updateOne({ _id: req.session.userId, totp_enabled: { $ne: true }, totp_secret: user.totp_secret }, { $set: { totp_enabled: true } });
		if (!enabled.matchedCount) return res.status(409).json({ error: '2FA setup changed. Please start setup again.' });

		res.json({ message: '2FA enabled successfully' });
	} catch (err) {
		log.error({ err, user_id: req.session?.userId }, '2FA confirm error');
		res.status(500).json({ error: '2FA confirmation failed' });
	}
});

// ---- Magic Link ----

router.post('/magic-link', async (req, res) => {
	try {
		const email = asString(req.body.email);
		if (!email) return res.status(400).json({ error: 'email required' });

		await sendMagicLink(email, getRequestBaseUrl(req));
		res.json({ message: 'If an account exists, a login link has been sent.' });
	} catch (err) {
		log.error({ err, email: req.body?.email }, 'Magic link error');
		res.status(500).json({ error: 'Failed to send magic link' });
	}
});

router.get('/profile/email-confirm', requireAuth, (req, res) => {
	res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
	res.render('auth/email_confirm', { token: asString(req.query.token) });
});

router.post('/profile/email-confirm', requireAuth, async (req, res) => {
	res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
	try {
		const user = await confirmEmailChange(asString(req.body.token), req.userId);
		return res.status(user ? 200 : 400).render('auth/email_confirm', { complete: Boolean(user), error: user ? null : 'This link is invalid, expired, replaced, or the address is already in use. Sign in to the account that requested it or request a new link.' });
	} catch (err) {
		log.error({ err }, 'Email confirmation failed');
		return res.status(500).render('auth/email_confirm', { error: 'Email confirmation failed. Please request a new link.' });
	}
});

router.head('/magic', (req, res) => {
	res.set('Allow', 'GET, POST');
	return res.status(405).end();
});

router.get('/magic', async (req, res) => {
	try {
		const token = asString(req.query.token);
		if (!token) return res.render('auth/magic', { error: 'Token required' });

		const isValid = await isMagicLinkValid(token);
		if (!isValid) {
			return res.render('auth/magic', { error: 'Invalid or expired magic link' });
		}

		return res.render('auth/magic', { token });
	} catch (err) {
		log.error({ err }, 'Magic link page error');
		return res.render('auth/magic', { error: 'Something went wrong. Please try again.' });
	}
});

router.post('/magic', async (req, res) => {
	try {
		const token = asString(req.body.token);
		if (!token) return res.render('auth/magic', { error: 'Token required' });

		const user = await verifyMagicLink(token);
		if (!user) return res.render('auth/magic', { error: 'Invalid or expired magic link' });
		if (user.verification_expires_at) {
			const confirmed = await confirmSignup({ _id: user._id, email: user.email, verification_expires_at: user.verification_expires_at, $or: [{ is_active: true }, { verification_deactivated: true }] }, req.isHosted);
			if (!confirmed) return res.render('auth/magic', { error: 'This account changed. Request another magic link.' });
			return res.redirect(await completeSignup(req, confirmed.user, confirmed.trial, confirmed.lifetime));
		}

		const tenantContext = await hydrateSessionForUser(req, user);
		if (!tenantContext?.activeTenant) {
			return res.render('auth/magic', { error: 'Your account does not have access to any active teams yet.' });
		}
		await recordSuccessfulLogin(req, user);

		return res.redirect(consumePostAuthRedirect(req));
	} catch (err) {
		log.error({ err }, 'Magic link verify error');
		return res.render('auth/magic', { error: 'Magic link verification failed' });
	}
});

router.all('/magic', (req, res) => {
	res.set('Allow', 'GET, POST');
	return res.status(405).json({ error: 'Method Not Allowed' });
});

// ---- Passkey ----

router.post('/passkey/register/options', async (req, res) => {
	try {
		if (!req.session?.userId) return res.status(401).json({ error: 'Not authenticated' });
		const user = await User.findById(req.session.userId);
		if (!user) return res.status(404).json({ error: 'User not found' });

		const options = await passkeyService.getRegistrationOptions(user);
		req.session.passkeyChallenge = options.challenge;
		res.json(options);
	} catch (err) {
		log.error({ err, user_id: req.session?.userId }, 'Passkey register options error');
		res.status(500).json({ error: 'Failed to generate passkey options' });
	}
});

router.post('/passkey/register/verify', async (req, res) => {
	try {
		if (!req.session?.userId) return res.status(401).json({ error: 'Not authenticated' });
		const user = await User.findById(req.session.userId);
		if (!user) return res.status(404).json({ error: 'User not found' });

		const challenge = req.session.passkeyChallenge;
		delete req.session.passkeyChallenge;

		const attestation = req.body.attestation;
		if (!attestation) return res.status(400).json({ error: 'Missing attestation data' });

		const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 100) : undefined;
		const browser_info = typeof req.body.browser_info === 'string' ? req.body.browser_info.trim().slice(0, 200) : undefined;

		await passkeyService.verifyAndSaveRegistration(user, attestation, challenge, { name, browser_info });
		res.json({ message: 'Passkey registered' });
	} catch (err) {
		log.error({ err, user_id: req.session?.userId }, 'Passkey register verify error');
		res.status(500).json({ error: 'Passkey registration failed' });
	}
});

router.post('/passkey/login/options', async (req, res) => {
	try {
		const options = await passkeyService.getAuthenticationOptions();
		req.session.passkeyChallenge = options.challenge;
		res.json(options);
	} catch (err) {
		log.error({ err }, 'Passkey login options error');
		res.status(500).json({ error: 'Failed to generate authentication options' });
	}
});

router.post('/passkey/login/verify', async (req, res) => {
	try {
		const challenge = req.session.passkeyChallenge;
		delete req.session.passkeyChallenge;

		const assertion = req.body.assertion;
		if (!assertion) return res.status(400).json({ error: 'Missing assertion data' });

		const { verification, passkey } = await passkeyService.verifyAuthentication(assertion, challenge);
		if (!verification.verified) {
			return res.status(401).json({ error: 'Passkey authentication failed' });
		}

		const user = await User.findOne({ _id: passkey.user, is_active: true, verification_expires_at: null });
		if (!user) return res.status(404).json({ error: 'User not found' });

		const tenantContext = await hydrateSessionForUser(req, user);
		if (!tenantContext?.activeTenant) {
			return res.status(403).json({ error: 'No active account access found' });
		}
		await recordSuccessfulLogin(req, user);

		res.json({
			user: toSafeUser(user),
			token: generateToken(user._id.toString(), tenantContext.activeTenant.host_id, tenantContext.activeTenant.tenantId),
			redirect_to: consumePostAuthRedirect(req),
		});
	} catch (err) {
		log.error({ err }, 'Passkey login verify error');
		res.status(500).json({ error: 'Passkey authentication failed' });
	}
});

// ---- Team Invite (disabled) ----

router.all('/team-invite', (req, res) => {
	res.status(410).format({
		html: () => res.send('Team invites are disabled. Team admins add users directly from Settings > My Team.'),
		json: () => res.json({ error: 'Team invites are disabled' }),
		default: () => res.type('text').send('Team invites are disabled'),
	});
});

// ---- Logout ----

router.post('/logout', async (req, res) => {
	try {
		await revokeCurrentUserSession(req.sessionID);
		await disconnectSessionSockets([publicSessionId(req.sessionID)]);
		await new Promise((resolve, reject) => req.session.destroy((err) => err ? reject(err) : resolve()));
		res.clearCookie('connect.sid');
		if (req.accepts('html')) return res.redirect('/login');
		res.json({ message: 'Logged out' });
	} catch (err) {
		log.error({ err }, 'Logout failed');
		return res.status(500).format({ html: () => res.send('Logout failed. Please try again.'), json: () => res.json({ error: 'Logout failed' }) });
	}
});

// ---- Render auth pages ----

router.get('/login', (req, res) => res.render('auth/login', { confirmationRequired: req.query.confirmation === 'required', oauth_continue: !!req.session?.oauthLoginReturnTo, redirect_to: peekPostAuthRedirect(req) }));
router.get('/signup', async (req, res) => {
	if (req.whiteLabelHostId) return res.redirect(new URL('/signup', config.appUrl).href);
	let checkout;
	try { checkout = signupSelection(req.query, req.isHosted); } catch { return res.status(400).send('Invalid signup selection.'); }
	if (checkout?.interval === 'lifetime') {
		try { await validateLifetimeSignup(checkout); }
		catch (err) {
			if (err.code === 'lifetime_unavailable') return res.status(err.status).render('auth/register', { error: err.message });
			throw err;
		}
		req.session.lifetimeSignup = checkout;
	} else if (req.session) delete req.session.lifetimeSignup;
	res.render('auth/register', { checkout });
});
router.get('/forgot-password', (req, res) => res.render('auth/forgot_password'));

// ---- Sysadmin: account picker page ----

router.get('/sysadmin', requireSysadmin, (req, res) => {
	res.render('auth/sysadmin_login');
});

// ---- Sysadmin: user search for impersonation ----

router.get('/api/v1/admin/users/search', requireSysadmin, async (req, res) => {
	try {
		const q = (req.query.q || '').trim();
		if (!q || q.length < 2) return res.json([]);

		const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
		const users = await User.find({
			$or: [{ name: regex }, { email: regex }],
		})
			.select('name email is_active')
			.limit(20)
			.lean();

		res.json(users);
	} catch (err) {
		log.error({ err }, 'Sysadmin user search error');
		res.status(500).json({ error: 'Search failed' });
	}
});

// ---- Sysadmin: impersonate a user ----

router.post('/api/v1/admin/impersonate', csrfProtection, requireSysadmin, async (req, res) => {
	try {
		const { userId } = req.body;
		if (!userId) return res.status(400).json({ error: 'userId required' });

		const user = await User.findById(userId);
		if (!user) return res.status(404).json({ error: 'User not found' });

		await hydrateSessionForUser(req, user, user.tenant?.toString(), user.host_id);
		req.session.impersonating = true;
		req.session.impersonatingName = user.name;

		res.json({ ok: true, redirect: '/dashboard' });
	} catch (err) {
		log.error({ err, user_id: req.body?.userId }, 'Impersonate error');
		res.status(500).json({ error: 'Impersonation failed' });
	}
});

// ---- Sysadmin: exit impersonation ----

router.post('/api/v1/admin/exit-impersonation', csrfProtection, requireSysadmin, (req, res) => {
	delete req.session.userId;
	delete req.session.tenantId;
	delete req.session.host_id;
	delete req.session.memberRole;
	delete req.session.impersonating;
	delete req.session.impersonatingName;

	res.json({ ok: true, redirect: '/sysadmin' });
});

// ---- Ajax partials ----

router.get('/ajax/forgot-password-success', (req, res) => res.render('ajax/forgot_password_success'));

export default router;

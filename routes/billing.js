import config from '../config.js';
import { createLifetimeCheckout, lifetimeStatus } from '../services/lifetime_service.js';
import { getStripe } from '../modules/stripe.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../modules/tenancy.js';
import { BILLING_SUBSCRIPTION_URL, fulfillCheckoutSession, getSubscriptionCancellationPortalStatus, hasManagedSubscription, createCheckoutSession, createPortalSession, handleWebhook } from '../services/billing_service.js';
import { canChoosePro, checkoutSelection, getBillingUserForHost, startHostedTrial } from '../services/subscription_access_service.js';
import { Tenant } from '../modules/tenancy.js';
import express from 'express';
import { createLogger } from '../modules/logger.js';
import { STREAMIENT_DEMO_READ_ONLY_MESSAGE, getStreamientDemoSession } from '../services/streamient_demo_service.js';

const log = createLogger('billing');

const router = Router();

// Billing management (checkout, trial, success, cancel, portal) is a browser
// flow only. OAuth/MCP/API bearer tokens — including knowledge and API tokens —
// must never reach it; requireAuth already resolved req.authMethod, and only a
// cookie-backed session qualifies.
function requireBrowserSession(req, res, next) {
	if (req.authMethod === 'session') return next();
	if (req.accepts('html')) return res.redirect('/login');
	return res.status(401).json({ error: 'Authentication required', code: 'browser_session_required' });
}

// Billing (checkout, trial, success, cancel, portal) is owner-only. The billing
// user is resolved from the tenant owner (getBillingUserForHost), so an ordinary
// member or admin must never start, change, or manage the owner's subscription.
export function requireBillingOwner(req, res, next) {
	if (req.memberRole === 'owner' && !req.session?.impersonating) return next();
	if (req.accepts('html')) return res.redirect('/settings/subscription');
	return res.status(403).json({ error: 'Only the account owner can manage billing', code: 'billing_owner_required' });
}

// ---- Webhook (raw body, no auth — Stripe verifies via signature) ----

export const billingWebhook = Router();
billingWebhook.post(
    '/billing/webhook',
    express.raw({ type: 'application/json' }),
    async (req, res) => {
        try {
            const sig = req.headers['stripe-signature'];
            if (!sig) return res.status(400).send('Missing Stripe-Signature header');
            await handleWebhook(req.body, sig);
            res.json({ received: true });
        } catch (err) {
            log.error({ err }, 'Stripe webhook error');
            if (err.type === 'StripeSignatureVerificationError') return res.status(400).send('Invalid Stripe signature');
            res.status(500).send('Webhook processing failed');
        }
    },
);

// ---- Checkout, success, cancel, portal (authenticated) ----

router.use('/billing', requireAuth, requireTenant, requireBrowserSession, requireBillingOwner, (req, res, next) => {
	if (!getStreamientDemoSession(req)) return next();
	req.managaniSkip = true;
	if (req.method === 'GET') return res.redirect('/dashboard');
	return res.status(409).json({ error: STREAMIENT_DEMO_READ_ONLY_MESSAGE, code: 'DEMO_READ_ONLY' });
});

router.use('/billing', async (req, res, next) => {
	const user = await getBillingUserForHost(req.host_id);
	if (!user || user.host_id !== req.host_id || String(user._id) !== String(req.userId)) return res.redirect('/login');
	// Legacy accounts did not have a verification deadline.
	if (user.verification_expires_at) return res.redirect('/dashboard');
	req.billingUser = user;
	return next();
});

function showBillingConflict(res, err) {
	return res.status(409).render('billing/checkout_cancel', { title: 'Check your subscription', message: err.message, retry_url: '/settings/subscription' });
}

router.get('/billing/checkout', async (req, res) => {
    try {
        const billingUser = req.billingUser;
        if (!req.isHosted || hasManagedSubscription(billingUser) || !(await Tenant.exists({ host_id: req.host_id, owner: req.userId, is_active: true, plan: 'free', 'deletion.requested_at': null }))) return res.redirect('/settings/subscription');

        const selection = checkoutSelection(req.query);
        if (!selection) return res.redirect('/settings/subscription');
        if (selection.plan === 'pro' && !await canChoosePro({ host_id: req.host_id, owner: req.userId })) {
            return showBillingConflict(res, { message: 'Pro allows 3 members including the owner and 10 active projects. Choose Team or reduce your workspace to these limits.' });
        }
        const checkoutUrl = await createCheckoutSession(billingUser, selection);
        res.redirect(checkoutUrl);
    } catch (err) {
        if (err.code === 'billing_conflict') return showBillingConflict(res, err);
        log.error({ err, user_id: req.userId }, 'Checkout error');
        res.status(500).render('billing/checkout_cancel', {
            title: 'Checkout Error',
            message: 'Something went wrong starting checkout. Please try again.',
            retry_url: '/settings/subscription',
        });
    }
});

async function lifetimeBilling(req, res) {
	if (!req.isHosted || !config.isHosted || !req.billingUser.is_verified || !req.billingUser.is_active) return res.sendStatus(404);
	try {
		if (req.method === 'POST') return res.json({ url: await createLifetimeCheckout(req.billingUser, req.body) });
		return res.json(await lifetimeStatus(req.billingUser, req.query.code));
	} catch (err) {
		if (err.code === 'lifetime_unavailable' || err.code === 'lifetime_quote_changed') return res.status(err.status).json({ error: err.message, code: err.code });
		log.error({ code: err.code, user_id: req.userId }, 'Lifetime checkout failed');
		return res.status(503).json({ error: 'Could not verify lifetime billing. Retry the same selection.' });
	}
}

router.get('/billing/lifetime', lifetimeBilling);
router.post('/billing/lifetime/checkout', lifetimeBilling);

router.post('/billing/trial', async (req, res) => {
	try {
		const { host_id, userId: owner, isHosted } = req;
		const result = await startHostedTrial({ host_id, owner, isHosted, selection: req.body });
		// Re-enter the dashboard with fresh workspace-scoped layout and entitlements.
		if (result === 'started') return res.redirect('/dashboard?trial=started');
		if (result === 'oversized') return showBillingConflict(res, { message: 'Pro allows 3 members including the owner and 10 active projects. Choose Team or reduce your workspace to these limits.' });
		return res.redirect('/settings/subscription');
	} catch (err) {
		log.error({ err, user_id: req.userId }, 'Start trial error');
		return res.redirect('/settings/subscription');
	}
});

router.get('/billing/success', async (req, res) => {
	const sessionId = req.query.session_id;
	if (typeof sessionId === 'string' && sessionId.startsWith('cs_')) {
		try {
			const stripe = getStripe();
			await fulfillCheckoutSession(req.billingUser, await stripe.checkout.sessions.retrieve(sessionId), stripe);
		} catch (err) {
			log.error({ err, user_id: req.userId }, 'Checkout return failed, awaiting Stripe webhook');
		}
	}
	res.redirect('/dashboard');
});

router.get('/billing/cancel', async (req, res) => {
    res.redirect(BILLING_SUBSCRIPTION_URL);
});

router.get('/billing/portal', async (req, res) => {
    try {
        const billingUser = req.billingUser;

        if (!hasManagedSubscription(billingUser)) return res.redirect('/settings/subscription');
		const portal = await getSubscriptionCancellationPortalStatus();
		if (!portal.enabled) return res.status(503).render('billing/checkout_cancel', { title: 'Subscription management unavailable', message: 'Subscription cancellation is not available in the billing portal. Please contact support.', retry_url: '/settings/subscription' });
		const portalUrl = await createPortalSession(billingUser, { configuration: portal.configuration });
        res.redirect(portalUrl);
    } catch (err) {
        if (err.code === 'billing_conflict') return showBillingConflict(res, err);
        log.error({ err, user_id: req.userId }, 'Portal error');
        res.redirect('/settings/subscription');
    }
});

export default router;

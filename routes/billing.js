import { getSubscriptionCancellationPortalStatus } from '../services/billing_service.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../modules/tenancy.js';
import { BILLING_SUBSCRIPTION_URL, applySubscriptionToUser, createCheckoutSession, createPortalSession, handleWebhook, resolveCheckoutPriceId, buildHostedTrialFields } from '../services/billing_service.js';
import { getBillingUserForHost } from '../services/subscription_access_service.js';
import { User } from '../model/user.js';
import { Tenant } from '../modules/tenancy.js';
import config from '../config.js';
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
	if (req.memberRole === 'owner') return next();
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
            res.status(400).send(`Webhook Error: ${err.message}`);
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

router.get('/billing/checkout', async (req, res) => {
    try {
        const billingUser = await getBillingUserForHost(req.host_id, req.userId);
        if (!billingUser) return res.redirect('/login');

        // Paid or Stripe-trialing users already have a subscription.
        if (['active', 'past_due', 'unpaid', 'paused'].includes(billingUser.subscription_status) || (billingUser.subscription_status === 'trialing' && billingUser.trial_source !== 'no_card')) {
            return res.redirect('/dashboard');
        }

        if (!resolveCheckoutPriceId()) {
            return res.status(500).render('billing/checkout_cancel', {
                title: 'Billing Setup Missing',
                message: 'Stripe price ID is not configured for the Pro plan.',
            });
        }

        const checkoutUrl = await createCheckoutSession(billingUser);
        res.redirect(checkoutUrl);
    } catch (err) {
        log.error({ err, user_id: req.userId }, 'Checkout error');
        res.status(500).render('billing/checkout_cancel', {
            title: 'Checkout Error',
            message: 'Something went wrong starting checkout. Please try again.',
        });
    }
});

// Start the in-app 7-day no-card Pro trial (once per account).
router.post('/billing/trial', async (req, res) => {
    try {
        if (!req.isHosted) return res.redirect('/settings/subscription');

        const billingUser = await getBillingUserForHost(req.host_id, req.userId);
        if (!billingUser) return res.redirect('/login');

        const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan').lean();
        const status = billingUser.subscription_status || 'incomplete';

        // Already entitled (paid or trialing) → nothing to do.
        if (tenant?.plan === 'pro' || status === 'active' || status === 'trialing' || status === 'past_due') {
            return res.redirect('/dashboard');
        }

        // Trial is one-time: any prior trial/subscription history disqualifies.
        const usedTrialBefore = Boolean(billingUser.trial_ends_at || billingUser.stripe_subscription_id) || status !== 'incomplete';
        if (usedTrialBefore) {
            return res.redirect('/settings/subscription?trial=used');
        }

        // Checkout or another trial request can complete after the eligibility check.
        const result = await User.updateOne({
            _id: billingUser._id,
            subscription_status: { $in: ['incomplete', null] },
            stripe_subscription_id: null,
            trial_ends_at: null,
        }, {
            $set: {
                ...buildHostedTrialFields(),
                trial_reminder_3d_sent_at: null,
                trial_reminder_24h_sent_at: null,
                trial_locked_at: null,
            },
        });

        res.redirect(result.matchedCount ? '/dashboard?trial=started' : '/settings/subscription');
    } catch (err) {
        log.error({ err, user_id: req.userId }, 'Start trial error');
        res.redirect('/settings/subscription');
    }
});

router.get('/billing/success', async (req, res) => {
    // Stripe redirects here after successful checkout.
    // First check if webhook already updated the status.
    const billingUser = await getBillingUserForHost(req.host_id, req.userId);
    if (billingUser && (['active', 'past_due', 'unpaid', 'paused'].includes(billingUser.subscription_status) || (billingUser.subscription_status === 'trialing' && billingUser.trial_source !== 'no_card'))) {
        return res.redirect('/dashboard');
    }

    // Webhook may not have arrived yet (especially in dev) — retrieve session directly from Stripe.
    const sessionId = req.query.session_id;
    if (sessionId && billingUser) {
        try {
            const { getStripe } = await import('../modules/stripe.js');
            const stripe = getStripe();
            const session = await stripe.checkout.sessions.retrieve(sessionId);

            if (session.status === 'complete' && session.mode === 'subscription' && session.metadata?.streamient_user_id === String(billingUser._id) && billingUser.host_id === req.host_id && billingUser.stripe_customer_id && session.customer === billingUser.stripe_customer_id && session.subscription) {
                const subscription = await stripe.subscriptions.retrieve(session.subscription);
                if (subscription.customer !== billingUser.stripe_customer_id || !['active', 'trialing'].includes(subscription.status)) return res.redirect('/dashboard');
                await applySubscriptionToUser(billingUser._id, subscription, session.customer);
                return res.redirect('/dashboard');
            }
        } catch (err) {
            log.error({ err, user_id: req.userId, session_id: sessionId }, 'Billing success: failed to retrieve Stripe session');
        }
    }

    // Last resort fallback — redirect to dashboard, webhook may still arrive
    res.redirect('/dashboard');
});

router.get('/billing/cancel', async (req, res) => {
    res.redirect(BILLING_SUBSCRIPTION_URL);
});

router.get('/billing/portal', async (req, res) => {
    try {
        const billingUser = await getBillingUserForHost(req.host_id, req.userId);
        if (!billingUser) return res.redirect('/login');

        if (!(await getSubscriptionCancellationPortalStatus()).enabled) return res.status(503).render('billing/checkout_cancel', { title: 'Subscription management unavailable', message: 'Subscription cancellation is not available in the billing portal. Please contact support.', retry_url: '/settings/subscription' });
		const portalUrl = await createPortalSession(billingUser);
        res.redirect(portalUrl);
    } catch (err) {
        log.error({ err, user_id: req.userId }, 'Portal error');
        res.redirect('/settings/subscription');
    }
});

export default router;

import { getStripe } from '../modules/stripe.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../modules/tenancy.js';
import { BILLING_SUBSCRIPTION_URL, fulfillCheckoutSession, getSubscriptionCancellationPortalStatus, hasManagedSubscription, createCheckoutSession, createPortalSession, handleWebhook, buildHostedTrialFields } from '../services/billing_service.js';
import { canChoosePro, getBillingUserForHost } from '../services/subscription_access_service.js';
import { User } from '../model/user.js';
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

        const { plan, interval = 'month' } = req.query;
        if (!['pro', 'team'].includes(plan) || !['month', 'year'].includes(interval)) return res.redirect('/settings/subscription');
        if (plan === 'pro' && !await canChoosePro({ host_id: req.host_id, owner: req.userId })) {
            return showBillingConflict(res, { message: 'Pro allows 3 members including the owner and 10 active projects. Choose Team or reduce your workspace to these limits.' });
        }
        const checkoutUrl = await createCheckoutSession(billingUser, { plan, interval });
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

// Start the in-app 7-day no-card Team trial (once per account).
router.post('/billing/trial', async (req, res) => {
    try {
        if (!req.isHosted) return res.redirect('/settings/subscription');

        const billingUser = req.billingUser;

        const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan').lean();
        const status = billingUser.subscription_status || 'incomplete';

        // Already entitled (paid or trialing) → nothing to do.
        if (tenant?.plan !== 'free' || status === 'active' || status === 'trialing' || status === 'past_due') {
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

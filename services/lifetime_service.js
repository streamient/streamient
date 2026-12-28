import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { LifetimePilot, lifetimePilotId } from '../model/lifetime_pilot.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { User } from '../model/user.js';
import { Tenant, acquireTenantWork } from '../modules/tenancy.js';
import { TENANT_LIMIT_FIELDS, TENANT_LIMIT_OVERRIDES } from '../modules/tenant_limits.js';
import { getStripe } from '../modules/stripe.js';
import { escapeAdminCsvCell } from './admin_user_export_service.js';
import { BILLING_SUBSCRIPTION_URL, ensureStripeCustomerForAccountHolder, isDeletionTrackingSubscription, listBillingObjects, matchesOwner, retireExpiredCheckout } from './billing_service.js';

const offerId = 'founding-v1';
const cap = 100;
const prices = { pro: 19900, team: 59900 };
const defaults = { team_projects: 20, pro_ai_daily: 1000, team_ai_daily: 5000 };
const positive = n => Number.isSafeInteger(n) && n > 0;
const reference = object => typeof object === 'string' ? object : object?.id;
const noSubscription = {
	$or: [
		{ subscription_status: { $in: ['canceled', 'incomplete_expired'] } },
		{ stripe_subscription_id: null, subscription_status: { $in: [null, 'incomplete', 'trial_expired'] } },
		{ stripe_subscription_id: null, subscription_status: 'trialing', trial_source: 'no_card' },
	],
};

function check(condition, message = 'Lifetime purchase unavailable.', status = 409) {
	if (!condition) throw Object.assign(new Error(message), { code: 'lifetime_unavailable', status });
}

function verify(condition) {
	if (!condition) throw new Error('Lifetime payment verification failed');
}

function configured(offer) {
	return offer?.enabled === true && [offer.team_projects, offer.pro_ai_daily, offer.team_ai_daily].every(positive);
}

export function lifetimeCode(value) {
	if (value == null || value === '') return '';
	check(typeof value === 'string' && /^[a-z0-9_-]{1,48}$/i.test(value.trim()), 'Invalid partner code.', 400);
	return value.trim().toUpperCase();
}

export function lifetimeQuote(ledger, plan, code = '', currency = config.stripe.currency) {
	check(config.isHosted && configured(ledger?.offer) && ['usd', 'eur'].includes(currency));
	check(plan === 'pro' || plan === 'team', 'Choose Pro or Team.', 400);
	check(ledger.orders.length < cap, 'All founding spots are taken or reserved.');
	const partner = ledger.codes.find(item => item.code === code);
	if (code) check(partner?.enabled && Date.parse(partner.expires_at) > Date.now() && ledger.orders.filter(item => item.code === code).length < partner.cap, 'Partner code unavailable.');
	const list = prices[plan];
	const discount_bps = partner?.discount_bps ?? 0;
	const subtotal = list - Math.floor((list * discount_bps + 5000) / 10000);
	const limits = {
		limit_projects: plan === 'pro' ? 10 : ledger.offer.team_projects,
		limit_users: plan === 'pro' ? 3 : 10,
		limit_ai_workflows_per_day: ledger.offer[plan + '_ai_daily'],
	};
	return { plan, currency, list, subtotal, limits, code, discount_bps, partner: partner?.partner || '', commission_bps: partner?.commission_bps ?? 0 };
}

// No Stripe calls in retriable transactions. Lock the ledger before checking either cap.
async function changePilot(change, initialize = false) {
	const pilot = lifetimePilotId();
	return mongoose.connection.transaction(async session => {
		const ledger = await LifetimePilot.findOneAndUpdate({ _id: pilot }, { $inc: { __v: 1 } }, { session, returnDocument: 'after', upsert: initialize }).lean();
		if (!change) return ledger;
		check(ledger);
		const result = await change(ledger, session);
		const { offer, codes, orders } = ledger;
		await LifetimePilot.updateOne({ _id: pilot }, { $set: { offer, codes, orders } }, { session });
		return result;
	});
}

export async function configureLifetime(input = {}) {
	const { enabled, team_projects, pro_ai_daily, team_ai_daily } = input;
	check(enabled === undefined || enabled === false || (enabled === true && input.confirm_enable === true), 'Confirm before enabling lifetime sales.', 400);
	check(enabled === false || [team_projects, pro_ai_daily, team_ai_daily].every(positive), 'Set positive Team projects and daily AI limits for both plans.', 400);
	return changePilot(ledger => {
		const current = ledger.offer || { enabled: false };
		if (enabled === false) ledger.offer = { ...current, enabled: false };
		else {
			// A stale form must not replace another admin's limits or edit a newly opened offer.
			const expected = input.expected_offer;
			const stopped = enabled === undefined && expected?.enabled === true && current.enabled === false;
			if (expected !== undefined) check(isDeepStrictEqual(stopped ? { ...expected, enabled: false } : expected, current), 'Offer changed. Reload Lifetime and review the current limits.');
			ledger.offer = { ...current, enabled: enabled ?? configured(current), team_projects, pro_ai_daily, team_ai_daily };
		}
		return ledger.offer;
	}, true);
}

export async function setLifetimePartner(input = {}) {
	const { enabled = true, discount_bps = 1000, commission_bps = 2000, expires_at, cap: uses } = input;
	const code = lifetimeCode(input.code);
	const partner = typeof input.partner === 'string' && input.partner.trim();
	check(code && partner && partner.length <= 120 && typeof enabled === 'boolean' && positive(uses) && uses <= cap, 'Invalid code, partner or cap.', 400);
	check([discount_bps, commission_bps].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000) && discount_bps < 10000, 'Invalid basis points.', 400);
	check(typeof expires_at === 'string' && Number.isFinite(Date.parse(expires_at)) && (!enabled || Date.parse(expires_at) > Date.now()), 'Invalid expiration.', 400);
	const item = { code, partner, enabled, discount_bps, commission_bps, expires_at: new Date(expires_at).toISOString(), cap: uses };
	return changePilot(ledger => {
		const old = ledger.codes.find(entry => entry.code === code);
		check(!old || old.partner === partner, 'Code already assigned.');
		if (old) Object.assign(old, item);
		else ledger.codes.push(item);
		return item;
	}, true);
}

export async function validateLifetimeSignup(selection) {
	const ledger = await LifetimePilot.findById(lifetimePilotId()).lean();
	lifetimeQuote(ledger, selection.plan, selection.code);
}

function publicQuote({ plan, currency, list, subtotal, limits, code, discount_bps }) {
	return { plan, currency, list, subtotal, limits, code, discount_bps };
}

function reviewedQuote(quote, reviewed) {
	if (!isDeepStrictEqual(reviewed, publicQuote(quote))) throw Object.assign(new Error('Lifetime terms changed. Review the updated price and limits before continuing.'), { code: 'lifetime_quote_changed', status: 409 });
	return quote;
}

export async function lifetimeStatus(user, code = '') {
	const ledger = await LifetimePilot.findById(lifetimePilotId()).lean();
	const order = ledger?.orders.find(item => item.id === user.lifetime_order && item.owner === String(user._id) && item.host_id === user.host_id);
	const enabled = configured(ledger?.offer) && ledger.orders.length < cap && !user.lifetime_order;
	const quotes = enabled ? ['pro', 'team'].map(plan => publicQuote(lifetimeQuote(ledger, plan, lifetimeCode(code)))) : [];
	let can_resume = false;
	let can_retry = false;
	if (order?.state === 'pending' && order.customer === user.stripe_customer_id && order.currency === config.stripe.currency && order.expires_at > Date.now() / 1000) {
		const sessions = getStripe().checkout.sessions;
		const history = order.session_id ? [] : await listBillingObjects(sessions, { customer: order.customer });
		const id = openCheckoutId(order, history);
		if (id) can_resume = isOpenCheckout(order, await sessions.retrieve(id, { expand: ['line_items'] }), id);
		else can_retry = configured(ledger.offer) && canCreateSession(order, history);
	}
	return { enabled, quotes, order: order ? { state: order.state, plan: order.plan, code: order.code, limits: order.limits, can_resume, can_retry } : null };
}

export async function lifetimeAdmin() {
	const ledger = await LifetimePilot.findById(lifetimePilotId()).lean();
	const orders = ledger?.orders || [];
	const codes = (ledger?.codes || []).map(item => ({ ...item, used: orders.filter(order => order.code === item.code).length }));
	return { offer: ledger?.offer || { enabled: false }, defaults, cap, reserved: orders.filter(order => !order.paid_at).length, sold: orders.filter(order => order.paid_at).length, codes };
}

export async function lifetimeCsv() {
	const fields = ['id', 'host_id', 'created_at', 'paid_at', 'state', 'review', 'plan', 'currency', 'list', 'code', 'partner', 'discount_bps', 'subtotal', 'tax', 'total', 'refunded', 'pending_refund', 'refund_ids', 'disputed', 'lost', 'retained', 'commission_bps', 'commission', 'session_id', 'payment_intent', 'charge'];
	const ledger = await LifetimePilot.findById(lifetimePilotId()).lean();
	const rows = (ledger?.orders || []).map(order => fields.map(field => escapeAdminCsvCell(order[field])).join(','));
	return [fields.join(','), ...rows, ''].join('\r\n');
}

async function reserve(user, plan, code, product, reviewed) {
	const { host_id, _id: owner, stripe_customer_id: customer } = user;
	return changePilot(async (ledger, session) => {
		const quote = reviewedQuote(lifetimeQuote(ledger, plan, code), reviewed);
		const id = randomUUID();
		const tenant = await Tenant.findOneAndUpdate({ host_id, owner, plan: 'free', lifetime_order: null, is_active: true, 'deletion.requested_at': null }, { $set: { lifetime_order: id, lifetime_state: 'pending' } }, { session, returnDocument: 'after' }).select('_id').lean();
		check(tenant);
		const result = await User.updateOne({ _id: owner, host_id, is_active: true, is_verified: true, verification_expires_at: null, stripe_customer_id: customer, stripe_checkout_attempt: null, lifetime_order: null, ...noSubscription }, { $set: { lifetime_order: id } }, { session });
		check(result.matchedCount, 'Another billing action is pending.');
		const projects = await Project.countDocuments({ host_id, is_active: true }, { readPreference: 'primary' }).session(session);
		const members = 1 + await TenantMember.countDocuments({ host_id, user: { $ne: owner } }, { readPreference: 'primary' }).session(session);
		check(projects <= quote.limits.limit_projects && members <= quote.limits.limit_users, 'Workspace exceeds the selected plan limits.');
		const order = { ...quote, id, host_id, tenant: String(tenant._id), owner: String(owner), customer, product, state: 'pending', revision: 0, created_at: new Date().toISOString(), expires_at: Math.floor(Date.now() / 1000) + 3600 };
		ledger.orders.push(order);
		return order;
	});
}

function metadata(order) {
	return { lifetime_order: order.id, offer: offerId, plan: order.plan, host_id: order.host_id, streamient_user_id: order.owner, tenant_id: order.tenant };
}

function sessionParams(order) {
	const price_data = { currency: order.currency, product: order.product, unit_amount: order.subtotal, tax_behavior: 'exclusive' };
	return {
		mode: 'payment', customer: order.customer, expires_at: order.expires_at,
		metadata: metadata(order), payment_intent_data: { metadata: metadata(order) },
		line_items: [{ price_data, quantity: 1 }], adaptive_pricing: { enabled: false },
		automatic_tax: { enabled: true }, customer_update: { address: 'auto' },
		success_url: BILLING_SUBSCRIPTION_URL + '?lifetime=return', cancel_url: BILLING_SUBSCRIPTION_URL,
	};
}

export async function createLifetimeCheckout(user, { plan, code, quote } = {}, stripe) {
	check(config.isHosted && user.is_active && user.is_verified && !user.verification_expires_at);
	code = lifetimeCode(code);
	const ledger = user.lifetime_order ? await changePilot() : await LifetimePilot.findById(lifetimePilotId()).lean();
	let order = ledger?.orders.find(item => item.id === user.lifetime_order && item.owner === String(user._id) && item.host_id === user.host_id);
	if (user.lifetime_order) {
		check(order?.state === 'pending' && order.plan === plan && order.code === code && order.customer === user.stripe_customer_id && order.currency === config.stripe.currency);
		if (quote !== undefined) reviewedQuote(order, quote);
	} else reviewedQuote(lifetimeQuote(ledger, plan, code), quote);
	stripe ||= getStripe();
	const release = await acquireTenantWork(user.host_id);
	try {
		const customer = await ensureStripeCustomerForAccountHolder(user, null, { stripe });
		const account = await stripe.customers.retrieve(customer);
		check(!account.deleted && account.id === customer && matchesOwner(account.metadata, user) && (account.metadata?.host_id || customer) === user.host_id);
		const subscriptions = await listBillingObjects(stripe.subscriptions, { customer, status: 'all' });
		check(subscriptions.every(sub => ['canceled', 'incomplete_expired'].includes(sub.status) || (reference(sub.customer) === customer && isDeletionTrackingSubscription(sub, { owner: user._id, host_id: user.host_id }))), 'Existing subscription. Check billing first.');
		const schedules = await listBillingObjects(stripe.subscriptionSchedules, { customer });
		check(schedules.every(item => ['canceled', 'completed', 'released'].includes(item.status)), 'Scheduled subscription. Check billing first.');
		const history = await listBillingObjects(stripe.checkout.sessions, { customer });
		const ended = new Set(subscriptions.filter(sub => ['canceled', 'incomplete_expired'].includes(sub.status)).map(sub => sub.id));
		check(!history.some(item => item.mode === 'subscription' && (item.status === 'open' || (item.status === 'complete' && item.payment_status === 'unpaid' && !ended.has(reference(item.subscription))))), 'Subscription checkout is pending.');
		const known = openCheckoutId(order, history);
		if (!order) {
			if (user.stripe_checkout_attempt) await retireExpiredCheckout(user, stripe, { history });
			const currency = config.stripe.currency;
			const key = 'streamient_' + plan + '_lifetime_' + currency;
			const { data: [price] } = await stripe.prices.list({ active: true, lookup_keys: [key], limit: 1 });
			check(price?.active && price.lookup_key === key && price.type === 'one_time' && price.currency === currency && price.billing_scheme === 'per_unit' && !price.transform_quantity && price.unit_amount === prices[plan] && typeof price.product === 'string', 'Lifetime price unavailable.');
			order = await reserve(user, plan, code, price.product, quote);
		}
		const sessions = stripe.checkout.sessions;
		if (!known && user.lifetime_order) {
			// Never recreate a checkout after sales stop, including during Stripe lookups.
			check(configured(ledger.offer));
			const current = await changePilot();
			check(configured(current?.offer) && current.orders.some(item => item.id === order.id && item.state === 'pending' && !item.session_id));
		}
		check(known || canCreateSession(order, history), 'Awaiting checkout verification.');
		const checkout = known ? await sessions.retrieve(known, { expand: ['line_items'] }) : await sessions.create(sessionParams(order), { idempotencyKey: order.id });
		check(isOpenCheckout(order, checkout, known), 'Awaiting checkout verification.');
		if (!order.session_id) await changePilot(current => {
			const slot = current.orders.find(item => item.id === order.id);
			check(slot?.state === 'pending' && (!slot.session_id || slot.session_id === checkout.id));
			slot.session_id = checkout.id;
		});
		return checkout.url;
	} finally { await release(); }
}

function canCreateSession(order, history) {
	return order.expires_at > Date.now() / 1000 + 1800 && !history.some(item => item.metadata?.lifetime_order === order.id);
}

function openCheckoutId(order, history) {
	const open = history.filter(item => item.status === 'open' && item.metadata?.offer === offerId);
	check(open.length <= 1 && open.every(item => order && item.metadata.lifetime_order === order.id), 'Another checkout is pending.');
	return order?.session_id || open[0]?.id;
}

function isOpenCheckout(order, checkout, known) {
	verifySession(order, checkout);
	if (checkout.status !== 'open' || checkout.payment_status !== 'unpaid' || !checkout.url) return false;
	if (known) {
		verify(checkout.id === known);
		verifyLineItem(order, checkout);
	}
	return checkout.expires_at === order.expires_at && checkout.expires_at > Date.now() / 1000;
}

function verifyMetadata(order, object) {
	verify(object && reference(object.customer) === order.customer && Object.entries(metadata(order)).every(([key, value]) => object.metadata?.[key] === value));
}

function verifySession(order, checkout) {
	verifyMetadata(order, checkout);
	verify(checkout.id && (!order.session_id || checkout.id === order.session_id) && checkout.mode === 'payment' && checkout.currency === order.currency && checkout.amount_subtotal === order.subtotal);
}

function verifyLineItem(order, checkout) {
	const item = checkout.line_items?.data?.[0];
	verify(checkout.line_items?.has_more === false && checkout.line_items.data.length === 1 && item.quantity === 1 && item.price?.type === 'one_time' && reference(item.price.product) === order.product && item.price.unit_amount === order.subtotal && item.price.currency === order.currency && item.price.tax_behavior === 'exclusive');
}

// Stripe amounts are integral minor units. Allocate partial reversals proportionally across tax and net.
export function lifetimeAmounts(order, total, refunded, disputes) {
	verify(positive(total) && total <= 99999999 && total >= order.subtotal && Number.isSafeInteger(refunded) && refunded >= 0 && refunded <= total);
	let disputed = 0;
	let lost = 0;
	for (const dispute of disputes) {
		verify(positive(dispute.amount) && dispute.amount <= total);
		if (dispute.status === 'lost') lost += dispute.amount;
		else if (!['won', 'warning_closed', 'prevented'].includes(dispute.status)) disputed += dispute.amount;
	}
	const balance = Math.max(0, total - refunded - lost);
	const retained = disputed ? 0 : Math.floor((order.subtotal * balance + Math.floor(total / 2)) / total);
	const commission = Math.floor((retained * order.commission_bps + 5000) / 10000);
	const state = refunded === total ? 'refunded' : disputed ? 'disputed' : lost ? 'lost' : 'active';
	return { state, total, tax: total - order.subtotal, refunded, disputed, lost, retained, commission };
}

async function paymentSnapshot(stripe, order, checkout, eventType) {
	verifySession(order, checkout);
	if (checkout.status === 'expired' && checkout.payment_status === 'unpaid' && !checkout.payment_intent) return { state: 'released' };
	if (!['complete', 'expired'].includes(checkout.status) || !checkout.payment_intent) return null;
	const intent = await stripe.paymentIntents.retrieve(reference(checkout.payment_intent), { expand: ['latest_charge'] });
	verifyMetadata(order, intent);
	verify(intent.id === reference(checkout.payment_intent) && (!order.payment_intent || order.payment_intent === intent.id) && intent.currency === order.currency && intent.amount === checkout.amount_total);
	if (checkout.payment_status === 'unpaid') {
		const failed = eventType === 'checkout.session.async_payment_failed' && intent.status === 'requires_payment_method';
		if ((intent.status === 'canceled' || failed) && intent.amount_received === 0 && !intent.latest_charge?.paid) return { state: 'released' };
		return null;
	}
	const total = checkout.amount_total;
	verify(checkout.status === 'complete' && checkout.payment_status === 'paid' && intent.status === 'succeeded' && intent.amount_received === total);
	verifyLineItem(order, checkout);
	verify(checkout.total_details?.amount_discount === 0 && checkout.total_details.amount_tax === total - order.subtotal && checkout.automatic_tax?.status === 'complete');
	const charge = intent.latest_charge;
	verify(charge?.id && (!order.charge || order.charge === charge.id) && reference(charge.payment_intent) === intent.id && reference(charge.customer) === order.customer && charge.status === 'succeeded' && charge.paid && charge.captured && charge.amount_captured === total && charge.currency === order.currency);
	const disputes = await listBillingObjects(stripe.disputes, { charge: charge.id });
	verify(disputes.every(item => reference(item.charge) === charge.id && item.currency === order.currency) && (!charge.disputed || disputes.length));
	const refunds = await listBillingObjects(stripe.refunds, { charge: charge.id });
	verify(refunds.every(item => reference(item.charge) === charge.id && item.currency === order.currency && positive(item.amount)));
	const refunded = refunds.filter(item => item.status === 'succeeded').reduce((sum, item) => sum + item.amount, 0);
	const pending = refunds.filter(item => ['pending', 'requires_action'].includes(item.status)).reduce((sum, item) => sum + item.amount, 0);
	verify(refunded <= charge.amount_refunded && charge.amount_refunded <= refunded + pending);
	return { ...lifetimeAmounts(order, total, refunded, disputes), pending_refund: pending, refund_ids: refunds.map(item => item.id).join(' '), payment_intent: intent.id, charge: charge.id, paid_at: new Date(charge.created * 1000).toISOString() };
}

const restoreFields = [...TENANT_LIMIT_FIELDS, ...Object.values(TENANT_LIMIT_OVERRIDES), 'billing_free_limits'];

async function publish(order, state, session) {
	const active = state === 'active';
	const release = ['released', 'refunded', 'lost'].includes(state);
	const tenantFilter = { _id: order.tenant, host_id: order.host_id, owner: order.owner, 'deletion.requested_at': null };
	const userFilter = { _id: order.owner, host_id: order.host_id, stripe_customer_id: order.customer };
	const previous = order.access_state || 'pending';
	const reacquire = ['refunded', 'lost'].includes(previous);
	if (reacquire && release) return;
	// A reinstatement cannot displace a later checkout, complimentary plan or subscription.
	const lock = reacquire ? null : order.id;
	const tenant = await Tenant.findOneAndUpdate({ ...tenantFilter, lifetime_order: lock, plan: previous === 'active' ? order.plan : 'free' }, { $inc: { __v: 1 } }, { session, returnDocument: 'after' }).select(restoreFields.join(' ')).lean();
	if (!tenant) return false;
	const owner = await User.updateOne({ ...userFilter, lifetime_order: lock, stripe_checkout_attempt: null, ...noSubscription }, release ? { $unset: { lifetime_order: '', lifetime_active: '' } } : { $set: { lifetime_order: order.id, lifetime_active: active } }, { session });
	if (!owner.matchedCount) return false;
	const set = {};
	const unset = {};
	const update = { $set: set, $unset: unset };
	if (release) Object.assign(unset, { lifetime_order: '', lifetime_state: '' });
	else Object.assign(set, { lifetime_order: order.id, lifetime_state: state });
	if (active && previous !== 'active') {
		update.$currentDate = { health_paid_since: true };
		unset.health_initial_done = '';
		order.previous = Object.fromEntries(restoreFields.filter(field => tenant[field] !== undefined).map(field => [field, tenant[field]]));
		Object.assign(set, order.limits, { plan: order.plan, ai_limit_override: true, project_limit_override: true, user_limit_override: true });
	} else if (!active && previous === 'active') {
		set.plan = 'free';
		for (const field of restoreFields) {
			if (Object.hasOwn(order.previous, field)) set[field] = order.previous[field];
			else unset[field] = '';
		}
	}
	const result = await Tenant.updateOne(tenantFilter, update, { session });
	verify(result.matchedCount);
	order.access_state = state;
	return true;
}

// A failed create can leave no webhook. Never release just because the local deadline passed.
export async function releaseExpiredLifetime(id, stripe) {
	check(config.isHosted && typeof id === 'string', 'Invalid reservation.', 400);
	const ledger = await LifetimePilot.findById(lifetimePilotId()).lean();
	const order = ledger?.orders.find(item => item.id === id);
	check(order?.state === 'pending' && order.currency === config.stripe.currency && order.expires_at < Date.now() / 1000, 'Reservation still pending or already settled.');
	stripe ||= getStripe();
	const history = await listBillingObjects(stripe.checkout.sessions, { customer: order.customer });
	const matches = history.filter(item => item.metadata?.lifetime_order === id);
	check(history.every(item => item.id && reference(item.customer) === order.customer), 'Cannot verify customer history.');
	check(matches.length <= 1 && (!order.session_id || matches[0]?.id === order.session_id), 'Cannot verify reservation.');
	if (!matches.length) {
		const account = await stripe.customers.retrieve(order.customer);
		check(!account.deleted && account.id === order.customer && (account.metadata?.host_id || account.id) === order.host_id && matchesOwner(account.metadata, { _id: order.owner, host_id: order.host_id }), 'Cannot verify billing owner.');
	} else {
		const checkout = await stripe.checkout.sessions.retrieve(matches[0].id);
		check(checkout.id === matches[0].id && checkout.status === 'expired' && (await paymentSnapshot(stripe, order, checkout))?.state === 'released', 'Checkout has not expired unpaid.');
	}
	await changePilot(async (current, session) => {
		const slot = current.orders.find(item => item.id === id);
		check(slot?.state === 'pending' && slot.session_id === order.session_id && !slot.paid_at && await publish(slot, 'released', session));
		current.orders.splice(current.orders.indexOf(slot), 1);
	});
}

// Only called after constructEvent. Event order and delivery IDs are not payment state.
export async function reconcileLifetime(event, stripe) {
	if (!config.isHosted) return;
	const object = event.data.object;
	const checkoutEvent = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired'].includes(event.type);
	const adjustment = /^(charge\.(refunded|refund\.updated|dispute\.)|refund\.)/.test(event.type);
	if (!adjustment && !(checkoutEvent && object.mode === 'payment' && object.metadata?.offer === offerId)) return;
	// Use the locked snapshot before deciding that a payment has no matching reservation.
	const ledger = await changePilot();
	if (!ledger?.orders.length) return;
	const chargeId = object.object === 'charge' ? object.id : reference(object.charge);
	let id = object.metadata?.lifetime_order;
	if (adjustment) {
		if (!chargeId || (object.currency && object.currency !== config.stripe.currency)) return;
		id = ledger.orders.find(item => item.charge === chargeId)?.id;
		if (!id && ledger.orders.some(item => !item.charge)) id = (await stripe.charges.retrieve(chargeId)).metadata?.lifetime_order;
	}
	const order = ledger.orders.find(item => item.id === id);
	if (!order || order.currency !== config.stripe.currency) return;
	let sessionId = checkoutEvent ? object.id : order.session_id;
	if (!sessionId) {
		const sessions = await listBillingObjects(stripe.checkout.sessions, { customer: order.customer });
		sessionId = sessions.find(item => item.metadata?.lifetime_order === order.id)?.id;
	}
	verify(sessionId && (!order.session_id || order.session_id === sessionId));
	const checkout = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
	verify(checkout.id === sessionId);
	const snapshot = await paymentSnapshot(stripe, order, checkout, event.type);
	if (!snapshot) {
		// Delayed Checkout completion may legitimately be unpaid. Retry unsettled terminal notifications.
		verify(event.type === 'checkout.session.completed' && object.payment_status === 'unpaid');
		return;
	}
	if (adjustment) verify(snapshot.charge === chargeId);
	await changePilot(async (current, session) => {
		const slot = current.orders.find(item => item.id === order.id);
		if (!slot) return;
		// A concurrent publication won during Stripe I/O. Ask Stripe to retry against fresh facts.
		verify(!slot.session_id || slot.session_id === sessionId);
		if (slot.revision !== order.revision) {
			verify(Object.entries(snapshot).every(([key, value]) => slot[key] === value));
			return;
		}
		if (snapshot.state === 'released') {
			verify(!slot.paid_at && await publish(slot, 'released', session));
			current.orders.splice(current.orders.indexOf(slot), 1);
			return;
		}
		if (slot.state !== snapshot.state || slot.review) {
			const applied = await publish(slot, snapshot.state, session);
			slot.review = applied === false;
		}
		Object.assign(slot, snapshot, { session_id: sessionId, revision: slot.revision + 1 });
	});
}

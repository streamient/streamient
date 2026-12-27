import { monthlyPrices } from './helpers/billing-prices.js';
import { mockTrashCleanup } from './helpers/trash-cleanup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Cron } from 'croner';

import config from '../config.js';
import { buildHostedTrialFields } from '../routes/auth.js';
import { BILLING_SUBSCRIPTION_URL, buildCheckoutSessionParams, buildPortalSessionParams, buildStripeCustomerParams, buildSubscriptionUserUpdate, createCheckoutSession, ensureStripeCustomerForAccountHolder, resolveCheckoutPlan, resolveCheckoutPriceId } from '../services/billing_service.js';
import { formatSignupNotificationDate } from '../services/email_service.js';
import { runEmailRetentionCleanup, runTrialLifecycle } from '../modules/scheduler.js';
import { deleteTenantData, getTenantTypesenseCollectionNames } from '../services/account_cleanup_service.js';
import { formatTrialEndsIn, hasProductAccess, hasProFeatureAccess, pickBillingUser } from '../services/subscription_access_service.js';

describe('no-card trial signup and billing helpers', () => {
	it('builds hosted no-card trial fields from configured trial days', () => {
		const now = new Date('2026-01-01T00:00:00.000Z');
		const fields = buildHostedTrialFields(now, 7);

		assert.equal(fields.subscription_status, 'trialing');
		assert.equal(fields.trial_source, 'no_card');
		assert.equal(fields.trial_ends_at.toISOString(), '2026-01-08T00:00:00.000Z');
	});

	it('formats signup notification dates with month and ordinal day', () => {
		assert.equal(formatSignupNotificationDate(new Date(2026, 10, 12)), 'Nov. 12th 2026');
		assert.equal(formatSignupNotificationDate(new Date(2026, 10, 1)), 'Nov. 1st 2026');
		assert.equal(formatSignupNotificationDate(new Date(2026, 10, 22)), 'Nov. 22nd 2026');
	});

	it('creates paid Checkout params without adding a second Stripe trial', () => {
		const params = buildCheckoutSessionParams({ _id: 'user-1', host_id: 'host-1' }, 'cus_123', 'price_123');

		assert.equal(params.mode, 'subscription');
		assert.equal(params.payment_method_collection, 'always');
		assert.deepEqual(params.line_items, [{ price: 'price_123', quantity: 1 }]);
		assert.equal(params.metadata.streamient_user_id, 'user-1');
		assert.equal(params.cancel_url, BILLING_SUBSCRIPTION_URL);
		assert.deepEqual(params.subscription_data, { metadata: { streamient_user_id: 'user-1', host_id: 'host-1' } });
	});

	it('returns from Stripe portal to this app’s subscription settings page', () => {
		const params = buildPortalSessionParams({ stripe_customer_id: 'cus_123' });

		assert.equal(params.customer, 'cus_123');
		assert.equal(params.return_url, BILLING_SUBSCRIPTION_URL);
		assert.equal(params.return_url, new URL('/settings/subscription', config.appUrl).href);
	});

	it('always resolves the Pro price for checkout (Pro is the only paid plan)', () => {
		const original = config.stripe.proPriceId;
		config.stripe.proPriceId = 'price_pro';
		try {
			assert.equal(resolveCheckoutPriceId(), 'price_pro');
		} finally {
			config.stripe.proPriceId = original;
		}
	});

	it('always resolves the Pro plan for checkout', () => {
		assert.equal(resolveCheckoutPlan(), 'pro');
		assert.equal(resolveCheckoutPlan('free'), 'pro');
		assert.equal(resolveCheckoutPlan('pro'), 'pro');
	});

	it('clears no-card trial lock fields when Stripe subscription state is applied', () => {
		const update = buildSubscriptionUserUpdate({ id: 'sub_123', status: 'active', trial_end: null }, 'cus_123');

		assert.equal(update.stripe_customer_id, 'cus_123');
		assert.equal(update.stripe_subscription_id, 'sub_123');
		assert.equal(update.subscription_status, 'active');
		assert.equal(update.trial_source, null);
		assert.equal(update.trial_ends_at, null);
		assert.equal(update.trial_reminder_3d_sent_at, null);
		assert.equal(update.trial_reminder_24h_sent_at, null);
		assert.equal(update.trial_locked_at, null);
	});

	it('builds Stripe customer params with host_id as the customer id', () => {
		const params = buildStripeCustomerParams(
			{
				_id: 'user-1',
				email: 'owner@example.com',
				name: 'Owner User',
				host_id: 'old-host',
				tenant: 'old-tenant',
			},
			{
				_id: 'tenant-1',
				host_id: 'host-1',
			},
		);

		assert.equal(params.id, 'host-1');
		assert.equal(params.email, 'owner@example.com');
		assert.equal(params.name, 'Owner User');
		assert.equal(params.metadata.host_id, 'host-1');
		assert.equal(params.metadata.tenant_id, 'tenant-1');
		assert.equal(params.metadata.streamient_user_id, 'user-1');
		assert.equal(params.metadata['Customer Type'], 'streamient');
	});

	it('creates a Stripe customer with host_id and stores it on the account holder', async () => {
		const user = {
			_id: 'user-1',
			email: 'owner@example.com',
			name: 'Owner User',
			host_id: 'host-1',
			tenant: 'tenant-1',
		};
		const tenant = { _id: 'tenant-1', host_id: 'host-1' };
		let createdPayload;
		let updateCall;
		const stripe = {
			subscriptions: { list: async () => ({ data: [], has_more: false }) },
			customers: {
				create: async (payload) => {
					createdPayload = payload;
					return { id: payload.id };
				},
			},
		};
		const userModel = {
			findOneAndUpdate(filter, pipeline) { return { select() { return this; }, lean: async () => ({ stripe_checkout_attempt: pipeline[0].$set.stripe_checkout_attempt.$ifNull[1].$literal }) }; },
			findByIdAndUpdate: async (...args) => {
				updateCall = args;
				return null;
			},
		};

		const customerId = await ensureStripeCustomerForAccountHolder(user, tenant, { stripe, userModel });

		assert.equal(customerId, 'host-1');
		assert.equal(createdPayload.id, 'host-1');
		assert.deepEqual(updateCall, ['user-1', { stripe_customer_id: 'host-1' }]);
		assert.equal(user.stripe_customer_id, 'host-1');
	});

	it('reuses a Stripe customer when the custom host_id customer already exists', async () => {
		const user = {
			_id: 'user-1',
			email: 'owner@example.com',
			name: 'Owner User',
			host_id: 'host-1',
			tenant: 'tenant-1',
		};
		let retrieveId;
		let updateCall;
		const stripe = {
			subscriptions: { list: async () => ({ data: [], has_more: false }) },
			customers: {
				create: async () => {
					const err = new Error('Customer already exists');
					err.raw = { code: 'resource_already_exists' };
					throw err;
				},
				retrieve: async (id) => {
					retrieveId = id;
					return { id };
				},
			},
		};
		const userModel = {
			findOneAndUpdate(filter, pipeline) { return { select() { return this; }, lean: async () => ({ stripe_checkout_attempt: pipeline[0].$set.stripe_checkout_attempt.$ifNull[1].$literal }) }; },
			findByIdAndUpdate: async (...args) => {
				updateCall = args;
				return null;
			},
		};

		const customerId = await ensureStripeCustomerForAccountHolder(user, null, { stripe, userModel });

		assert.equal(customerId, 'host-1');
		assert.equal(retrieveId, 'host-1');
		assert.deepEqual(updateCall, ['user-1', { stripe_customer_id: 'host-1' }]);
	});

	it('does not recreate existing Stripe customers, including legacy cus ids', async () => {
		const user = {
			_id: 'user-1',
			email: 'owner@example.com',
			name: 'Owner User',
			host_id: 'host-1',
			tenant: 'tenant-1',
			stripe_customer_id: 'cus_legacy',
		};
		let createCalled = false;
		let updateCalled = false;
		const stripe = {
			subscriptions: { list: async () => ({ data: [], has_more: false }) },
			customers: {
				create: async () => {
					createCalled = true;
					return { id: 'host-1' };
				},
			},
		};
		const userModel = {
			findByIdAndUpdate: async () => {
				updateCalled = true;
			},
		};

		const customerId = await ensureStripeCustomerForAccountHolder(user, null, { stripe, userModel });

		assert.equal(customerId, 'cus_legacy');
		assert.equal(createCalled, false);
		assert.equal(updateCalled, false);
	});

	it('creates the host_id Stripe customer before checkout when missing', async () => {
		const original = config.stripe.proPriceId;
		config.stripe.proPriceId = 'price_pro';
		const user = {
			_id: 'user-1',
			email: 'owner@example.com',
			name: 'Owner User',
			host_id: 'host-1',
			tenant: 'tenant-1',
		};
		let checkoutParams;
		let updateCall;
		const stripe = {
			subscriptions: { list: async () => ({ data: [], has_more: false }) },
			customers: {
				create: async (payload) => ({ id: payload.id }),
			},
			prices: monthlyPrices(4900),
			checkout: {
				sessions: {
					list: async () => ({ data: [], has_more: false }),
					retrieve: async () => ({ ...checkoutParams, line_items: { data: [{ price: { id: 'price_pro' } }] }, id: 'cs_one', status: 'open', url: 'https://checkout.example/session' }),
					create: async (params) => {
						checkoutParams = params;
						return { id: 'cs_one', status: 'open', url: 'https://checkout.example/session' };
					},
				},
			},
		};
		const userModel = {
			updateOne: async () => ({ matchedCount: 1 }),
			findOneAndUpdate(filter, pipeline) { return { select() { return this; }, lean: async () => ({ stripe_checkout_attempt: pipeline[0].$set.stripe_checkout_attempt.$ifNull[1].$literal }) }; },
			findByIdAndUpdate: async (...args) => {
				updateCall = args;
				return null;
			},
		};

		try {
			const url = await createCheckoutSession(user, { stripe, userModel });

			assert.equal(url, 'https://checkout.example/session');
			assert.equal(checkoutParams.customer, 'host-1');
			assert.equal(checkoutParams.line_items[0].price, 'price_pro');
			assert.deepEqual(updateCall, ['user-1', { stripe_customer_id: 'host-1' }]);
		} finally {
			config.stripe.proPriceId = original;
		}
	});
});

describe('no-card trial scheduler lifecycle', () => {
	it('sends separate reminders and downgrades expired trials to Free (no tenant deletion)', async () => {
		const now = new Date('2026-01-01T09:00:00.000Z');
		const threeDayUser = {
			_id: 'user-3d',
			email: 'three@example.com',
			name: 'Three',
			trial_ends_at: new Date(now.getTime() + 2.5 * 24 * 60 * 60 * 1000),
		};
		const twentyFourHourUser = {
			_id: 'user-24h',
			email: 'day@example.com',
			name: 'Day',
			trial_ends_at: new Date(now.getTime() + 6 * 60 * 60 * 1000),
		};
		const expiredUser = {
			_id: 'user-expired',
			email: 'expired@example.com',
			name: 'Expired',
			trial_ends_at: new Date(now.getTime() - 60 * 1000),
		};

		const findResponses = [[threeDayUser], [twentyFourHourUser], [expiredUser]];
		const findQueries = [];
		const updateOneCalls = [];
		const userModel = {
			find: async (query) => {
				findQueries.push(query);
				return findResponses.shift();
			},
			updateOne: async (query, update) => {
				updateOneCalls.push({ query, update });
				return { matchedCount: 1, modifiedCount: 1 };
			},
		};
		const threeDayEmails = [];
		const twentyFourHourEmails = [];
		const expiredEmails = [];

		const summary = await runTrialLifecycle({
			now,
			userModel,
			send3DayEmail: async (email) => { threeDayEmails.push(email); return { accepted: [email] }; },
			send24HourEmail: async (email) => { twentyFourHourEmails.push(email); return { accepted: [email] }; },
			sendExpiredEmail: async (email) => { expiredEmails.push(email); return { accepted: [email] }; },
		});

		assert.deepEqual(threeDayEmails, ['three@example.com']);
		assert.deepEqual(twentyFourHourEmails, ['day@example.com']);
		assert.deepEqual(expiredEmails, ['expired@example.com']);
		assert.equal(updateOneCalls[0].update.$set.trial_reminder_3d_sent_at, now);
		assert.equal(updateOneCalls[1].update.$set.trial_reminder_24h_sent_at, now);
		assert.equal(updateOneCalls[2].update.$set.subscription_status, 'trial_expired');
		assert.equal(updateOneCalls[2].update.$set.trial_locked_at, now);
		assert.equal(findQueries[2].$or[0].trial_locked_at, null);
		// No deletion phase: only three find() calls (3d, 24h, expired).
		assert.equal(findQueries.length, 3);
		assert.deepEqual(summary, { reminders_3d: 1, reminders_24h: 1, expired: 1 });
	});
});

describe('email retention scheduler cleanup', () => {
	it('permanently deletes spam and trash emails older than 30 days', async (t) => {
		mockTrashCleanup(t);
		const now = new Date('2026-01-31T02:30:00.000Z');
		const trashEmail = { _id: 'trash-email', host_id: 'host-1' };
		const secondTrashEmail = { _id: 'trash-email-2', host_id: 'host-1' };
		const spamEmail = { _id: 'spam-email', host_id: 'host-2' };
		const findQueries = [];
		const findLimits = [];
		const readPreferences = [];
		const deleteQueries = [];
		const removedSearchDocs = [];
		const removedGraphLinks = [];
		const findBatches = [[trashEmail, secondTrashEmail, spamEmail], []];
		const emailModel = {
			find: (query) => {
				findQueries.push(query);
				const chain = {
					select: (fields) => {
					assert.equal(fields, '_id host_id');
						return chain;
					},
					limit: (limit) => {
						findLimits.push(limit);
						return chain;
					},
					read: (preference) => {
						readPreferences.push(preference);
						return chain;
					},
					lean: async () => findBatches.shift(),
				};
				return chain;
			},
			findOneAndDelete: async (query) => {
				deleteQueries.push(query);
				return [trashEmail, secondTrashEmail, spamEmail].find((doc) => doc._id === query.$and[1]._id);
			},
		};

		const summary = await runEmailRetentionCleanup({
			now,
			emailModel,
			batchSize: 25,
			removeSearchDocuments: async (hostId, type, ids) => removedSearchDocs.push({ hostId, type, ids }),
			removeGraphLinks: async (hostId, ids) => removedGraphLinks.push({ hostId, ids }),
		});

		assert.equal(summary.deleted, 3);
		assert.equal(summary.cutoff.toISOString(), '2026-01-01T02:30:00.000Z');
		assert.equal(findLimits[0], 25);
		assert.deepEqual(readPreferences, []);
		assert.deepEqual(findQueries[0], {
			$or: [
				{ in_trash: true, trashed_at: { $lte: summary.cutoff } },
				{ in_trash: { $ne: true }, mailbox: 'spam', updatedAt: { $lte: summary.cutoff } },
			],
		});
		assert.deepEqual(deleteQueries, [trashEmail, secondTrashEmail, spamEmail].map((doc) => ({ $and: [findQueries[0], { _id: doc._id, host_id: doc.host_id }] })));
		assert.deepEqual(removedSearchDocs, [
			{ hostId: 'host-1', type: 'emails', ids: ['trash-email', 'trash-email-2'] },
			{ hostId: 'host-2', type: 'emails', ids: ['spam-email'] },
		]);
		assert.deepEqual(removedGraphLinks, [
			{ hostId: 'host-1', ids: ['trash-email', 'trash-email-2'] },
			{ hostId: 'host-2', ids: ['spam-email'] },
		]);
	});
});

describe('subscription product access', () => {
	it('locks no-card trials immediately after trial_ends_at', () => {
		const now = new Date('2026-01-08T00:00:00.000Z');

		assert.equal(hasProductAccess({ subscription_status: 'active' }, now), true);
		assert.equal(hasProductAccess({ subscription_status: 'trialing', trial_source: 'stripe' }, now), true);
		assert.equal(hasProductAccess({
			subscription_status: 'trialing',
			trial_source: 'no_card',
			trial_ends_at: new Date('2026-01-08T00:00:01.000Z'),
		}, now), true);
		assert.equal(hasProductAccess({
			subscription_status: 'trialing',
			trial_source: 'no_card',
			trial_ends_at: new Date('2026-01-08T00:00:00.000Z'),
		}, now), false);
		assert.equal(hasProductAccess({ subscription_status: 'trial_expired' }, now), false);
	});

	it('allows active trials to use Pro-gated features', () => {
		const now = new Date('2026-01-07T00:00:00.000Z');
		const trialUser = {
			subscription_status: 'trialing',
			trial_source: 'no_card',
			trial_ends_at: new Date('2026-01-08T00:00:00.000Z'),
		};
		const expiredTrialUser = {
			...trialUser,
			trial_ends_at: new Date('2026-01-06T00:00:00.000Z'),
		};

		assert.equal(hasProFeatureAccess(trialUser, 'free', true, now), true);
		assert.equal(hasProFeatureAccess(expiredTrialUser, 'free', true, now), false);
		assert.equal(hasProFeatureAccess({ subscription_status: 'incomplete' }, 'free', true, now), false);
		assert.equal(hasProFeatureAccess({ subscription_status: 'active' }, 'pro', true, now), true);
		assert.equal(hasProFeatureAccess(null, 'free', false, now), true);
	});

	it('uses the tenant owner as the billing user when a member is signed in', () => {
		const member = { _id: 'member-id', subscription_status: 'incomplete' };
		const owner = { _id: 'owner-id', subscription_status: 'active' };

		assert.equal(pickBillingUser(member, owner), owner);
		assert.equal(hasProductAccess(pickBillingUser(member, owner)), true);
	});

	it('formats trial end text as days remaining', () => {
		const now = new Date('2026-01-01T00:00:00.000Z');

		assert.equal(formatTrialEndsIn({
			trial_ends_at: new Date('2026-01-08T00:00:00.000Z'),
		}, now), 'Trial ends in 7 days');
		assert.equal(formatTrialEndsIn({
			trial_ends_at: new Date('2026-01-05T00:00:00.000Z'),
		}, now), 'Trial ends in 4 days');
		assert.equal(formatTrialEndsIn({
			trial_ends_at: new Date('2026-01-02T00:00:00.000Z'),
		}, now), 'Trial ends in 1 day');
	});
});


describe('account deletion requires a durable request', () => {
	it('rejects synchronous deletion of a live tenant', async () => {
		const models = { Tenant: { findOne: () => ({ read() { return this; }, lean: async () => ({ _id: 'tenant-1', host_id: 'host-1' }) }) } };
		await assert.rejects(deleteTenantData('host-1', 'tenant-1', { models }), /must be requested/);
	});
});

it('trial expiry rechecks eligibility and skips a paid upgrade, extended trial, or existing lock', async () => {
	const now = new Date('2026-01-01T09:00:00Z');
	for (const change of [{ subscription_status: 'active' }, { trial_source: 'stripe' }, { trial_ends_at: new Date('2026-02-01') }, { trial_locked_at: now }, {}]) {
		const current = { _id: 'trial', trial_source: 'no_card', subscription_status: 'trialing', trial_ends_at: new Date('2025-12-31'), trial_locked_at: null, ...change };
		let reads = 0;
		let emails = 0;
		const summary = await runTrialLifecycle({ now, userModel: {
			find: async () => ++reads === 3 ? [{ _id: 'trial', trial_ends_at: new Date('2025-12-31') }] : [],
			updateOne: async (filter, update) => {
				assert.deepEqual(filter, { _id: 'trial', trial_source: 'no_card', subscription_status: 'trialing', trial_ends_at: new Date('2025-12-31'), trial_locked_at: null });
				const matched = current.trial_source === filter.trial_source && current.subscription_status === filter.subscription_status && +current.trial_ends_at === +filter.trial_ends_at && current.trial_locked_at === null;
				if (matched) Object.assign(current, update.$set);
				return { matchedCount: Number(matched) };
			},
		}, sendExpiredEmail: async () => { emails++; return { accepted: ['owner@example.com'] }; } });
		assert.equal(emails, Object.keys(change).length ? 0 : 1);
		assert.equal(summary.expired, emails);
		assert.equal(current.subscription_status, change.subscription_status || (emails ? 'trial_expired' : 'trialing'));
	}
});

it('concurrent schedulers claim a reminder once before sending', async () => {
	const now = new Date();
	const user = { _id: 'trial', trial_ends_at: new Date(now.getTime() + 2.5 * 86400000) };
	let claimed = false;
	let sends = 0;
	const userModel = {
		find: async (filter) => filter.trial_reminder_3d_sent_at === null ? [user] : [],
		updateOne: async (filter) => {
			assert.equal(filter.trial_source, 'no_card');
			assert.equal(filter.subscription_status, 'trialing');
			assert.equal(filter.trial_ends_at, user.trial_ends_at);
			const matchedCount = Number(!claimed);
			claimed = true;
			return { matchedCount };
		},
	};
	const results = await Promise.all(Array.from({ length: 8 }, () => runTrialLifecycle({ now, userModel, send3DayEmail: async () => { assert.equal(claimed, true); sends++; return { accepted: ['owner@example.com'] }; } })));
	assert.equal(sends, 1);
	assert.equal(results.reduce((sum, result) => sum + result.reminders_3d, 0), 1);
});
it('checkout rejects a remote past-due subscription before creating a session', async () => {
	const original = config.stripe.proPriceId;
	config.stripe.proPriceId = 'price_pro';
	try {
		await assert.rejects(createCheckoutSession({ stripe_customer_id: 'cus_1' }, { userModel: {}, stripe: { prices: monthlyPrices(4900), subscriptions: { list: async () => ({ data: [{ id: 'sub_paid', status: 'past_due', items: { data: [{ price: { id: 'price_pro' } }] } }], has_more: false }) }, checkout: { sessions: { create: () => assert.fail('duplicate checkout') } } } }), /existing subscription/);
	} finally { config.stripe.proPriceId = original; }
});

it('the next scheduled scan retries rejected 3-day and 24-hour notices within their delivery windows', async () => {
	const source = readFileSync(new URL('../modules/scheduler.js', import.meta.url), 'utf8');
	const [, schedule] = source.match(/new Cron\('([^']+)', async \(\) => \{\s*try \{\s*const summary = await runTrialLifecycle\(\)/);
	const [now, next] = new Cron(schedule, { paused: true, timezone: 'UTC' }).nextRuns(2, new Date('2026-01-01T08:59:59Z'));
	assert.equal(next - now, 3600000);
	for (const [field, hours] of [['trial_reminder_3d_sent_at', 72], ['trial_reminder_24h_sent_at', 20]]) {
		const user = { _id: 'trial', email: 'owner@example.com', trial_ends_at: new Date(+now + hours * 3600000) };
		let sends = 0;
		const userModel = {
			find: async (query) => {
				if (query[field] !== null || user[field]) return [];
				const end = query.trial_ends_at;
				return user.trial_ends_at > end.$gt && user.trial_ends_at <= end.$lte ? [user] : [];
			},
			updateOne: async (query, update) => {
				if ((user[field] ?? null) !== query[field]) return { matchedCount: 0 };
				user[field] = update.$set?.[field];
				return { matchedCount: 1 };
			},
		};
		const send = async () => ++sends === 1 ? { accepted: [], rejected: [user.email] } : { accepted: [user.email] };
		const scan = (now) => runTrialLifecycle({ now, userModel, send3DayEmail: send, send24HourEmail: send });
		await scan(new Date(+now - 5 * 3600000));
		assert.equal(sends, 0);
		await scan(now);
		await Promise.all([scan(next), scan(next)]);
		assert.equal(sends, 2);
		assert.equal(user[field], next);
	}
});

it('downgrades once and retries only confirmed expiry notice failures on recent, still-expired accounts', async () => {
	const now = new Date('2026-01-01T09:00:00Z');
	for (const scenario of ['rejected', 'smtp', 'unknown', 'lost reply', 'upgraded', 'old', 'historical']) {
		const user = { _id: 'trial', trial_source: 'no_card', trial_ends_at: new Date(+now - 60000), subscription_status: 'trialing', trial_locked_at: null };
		if (scenario === 'historical') Object.assign(user, { subscription_status: 'trial_expired', trial_locked_at: now });
		let sends = 0;
		const userModel = {
			find: async (query) => {
				if (!query.$or) return [];
				const [due, retry] = query.$or;
				if (user.subscription_status === due.subscription_status && !user.trial_locked_at) return [{ ...user }];
				if (user.subscription_status !== retry.subscription_status || user.trial_locked_at <= retry.trial_locked_at.$gt || !(user.trial_expiry_retry_at <= retry.trial_expiry_retry_at.$lte)) return [];
				const snapshot = { ...user };
				if (scenario === 'upgraded') user.subscription_status = 'active';
				return [snapshot];
			},
			updateOne: async (filter, update) => {
				if (filter.subscription_status !== user.subscription_status || filter.trial_locked_at !== user.trial_locked_at) return { matchedCount: 0 };
				if (filter.trial_expiry_retry_at && !(user.trial_expiry_retry_at <= filter.trial_expiry_retry_at.$lte)) return { matchedCount: 0 };
				Object.assign(user, update.$set);
				if (update.$unset) delete user.trial_expiry_retry_at;
				return { matchedCount: 1 };
			},
		};
		const sendExpiredEmail = async () => {
			if (++sends > 1) return { accepted: ['owner@example.com'] };
			if (scenario === 'smtp') throw Object.assign(new Error('rejected'), { responseCode: 451 });
			if (scenario === 'lost reply') throw Object.assign(new Error('timeout'), { command: 'DATA' });
			if (scenario === 'unknown') return;
			return { accepted: [], rejected: ['owner@example.com'] };
		};
		const scan = (now) => runTrialLifecycle({ now, userModel, sendExpiredEmail });
		assert.equal((await scan(now)).expired, scenario === 'historical' ? 0 : 1, scenario);
		assert.equal(user.subscription_status, 'trial_expired');
		const next = new Date(+now + (scenario === 'old' ? 25 : 1) * 3600000);
		const results = await Promise.all([scan(next), scan(next)]);
		await scan(new Date(+next + 3600000));
		assert.equal(results[0].expired + results[1].expired, 0);
		assert.equal(user.trial_locked_at, now);
		assert.equal(sends, scenario === 'historical' ? 0 : ['smtp', 'rejected'].includes(scenario) ? 2 : 1, scenario);
		if (scenario === 'upgraded') assert.equal(user.subscription_status, 'active');
	}
});

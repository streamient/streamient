---
title: Streamient founding pilot backend
description: Configure the hosted lifetime pilot, connect signup and checkout, test reservation limits, and review partner commissions and reversals.
---

# Streamient founding pilot backend

This is an internal handoff. Sales default to off. No new environment flag or billing interval belongs in the recurring catalog.

## Save limits with sales off

1. Sign in to **Admin > Lifetime**. Confirm **New sales are off**. If sales are already live, coordinate a stop before setup. Stopping sales preserves reservations and purchases.
2. Review the fields. A fresh pilot or a ledger with missing fields shows the founding defaults for those fields only. Pro has 10 projects, 3 members and 1,000 daily AI workflows. Team has 20 projects, 10 members and 5,000 daily AI workflows. The owner counts as a member. Keep any intentional custom values.
3. Select **Save limits with sales off**. Confirm **Offer saved. Sales are off.** Reopen the page and check the saved values. If the offer changed, reload and review it before saving again.
4. Leave sales off until all launch checks pass. **Save limits and enable sales** requires a separate confirmation.

Each workspace shares one allowance per UTC day. An active Lifetime workspace must use its own OpenAI or Gemini key. Removing the last key stops AI workflows. There is no managed fallback.

## Launch checks

- Verify that both regional apps and webhook handlers resolve `MONGO_URI` to the same transaction-capable MongoDB deployment and database. The ledger, workspace and owner use the same Mongoose connection and transaction. There is no separate ledger connection. Separate databases would each allocate 100 places. Never delete or reset the ledger.
- Compare redacted runtime evidence from both regions, including the deployment identity, database name and collection UUID for `lifetimepilots`. Matching counts, replica set names or the fixed ID `founding-v1` alone cannot establish sharing. In an authorized isolated two-region test, race USD and EUR checkouts for the last place. Verify one reservation, one rejection and the same order ID and counts in both regions. If regional databases are separate, keep sales off.
- Confirm a hosted `APP_URL` and request host. The existing `APP_LOCATION=eu` selects EUR. The US region selects USD. Check Stripe Tax configuration, product tax categories, and the existing webhook secret in an authorized test environment.
- Prepare active one-time, per-unit Stripe prices with lookup keys `streamient_{pro|team}_lifetime_{usd|eur}`. Unit amounts are 19900 and 59900. Checkout uses that product and a server-calculated exclusive-tax price. No promotion field, subscription, payout or automatic renewal is created by lifetime checkout.
- Subscribe the existing signed `POST /billing/webhook` to Checkout completion, async success, async failure and expiry, charge refunds, refund creation and updates including failures, and charge dispute creation, updates, closure, funds withdrawal and reinstatement. Verify duplicate delivery and both regional catalogs in test mode before enabling.
- Run a test purchase and refund in each currency. Check the discounted subtotal, tax, partner attribution, commission and reversal against the sales CSV. Verify that a full refund restores previous access and keeps the paid place counted. Local tests simulate Stripe. They cannot establish live catalog, tax, webhook or regional configuration.

## Browser contract

Use same-origin browser sessions. Send JSON, `Accept: application/json` and the existing `X-CSRF-Token` on writes. Owner billing excludes bearer authentication, impersonation, demo sessions, other members and unverified signups. The admin routes require the separate admin login. Invalid input returns 400. Unavailable offers and conflicting billing states return 409. On an uncertain checkout result retry the same selection.

- `GET /signup?plan=pro&interval=lifetime&code=EXAMPLE` returns the existing registration template with `checkout.plan`, `checkout.interval` and normalized `checkout.code`. Render a one-time purchase explanation in place of trial copy for this interval. Submit these fields with name and email to `POST /signup`. The session also carries the code for the existing form. Email or magic-link confirmation redirects to `/settings/subscription?plan=pro&interval=lifetime&code=EXAMPLE`. This is intent only. Recheck availability before purchase. Handle a 409 with code `lifetime_unavailable` separately from an existing email address.
- `GET /billing/lifetime?code=EXAMPLE` returns `{enabled, quotes, order}`. Omit the optional code for list prices. Quotes contain `plan, currency, list, subtotal, limits, code, discount_bps`. Limits use `limit_projects, limit_users, limit_ai_workflows_per_day`. Amounts are minor units before tax. Display offers only when the workspace can upgrade. The page also has `lifetime_state`. An existing order gives `state, plan, code, limits` with no new quotes. Display its limits instead of standard defaults. Suppress recurring purchase actions while pending, active or disputed.
- For a new reservation, send `POST /billing/lifetime/checkout` with `plan`, optional `code` and the complete `quote` object shown to the owner from the GET response. The reservation transaction compares the plan, normalized code, currency, list price, discount, subtotal and all three limits with the current server quote. A missing or different quote returns 409 with `lifetime_quote_changed`. Refresh the offers and wait for the owner to choose checkout again. Never retry changed terms automatically.
- To resume a pending checkout, send just the same plan and optional code. The reservation keeps its original terms. Navigate to the returned `url`. The return to `/settings/subscription?lifetime=return` grants nothing. Refresh status for delayed payment. Closing the window does not release a spot.
- While payment is pending, project and member creation enforce the lower of the current and reserved ceilings in the creation transaction. The owner counts as one member. Existing resources, trial details and access stay intact. A verified release removes the reservation ceiling. Verified payment activates the reserved plan.
- If a recurring checkout response was lost before the session ID was stored, the expiry webhook or a checkout retry can reconcile the attempt. After its deadline, Stripe history must identify one matching expired, unpaid subscription checkout for the same customer, owner, workspace and expiry. The retrieved session must confirm the price and quantity and have no subscription or payment intent. Missing, conflicting or unverifiable evidence keeps the lock. A late result cannot clear a replacement attempt.

## Admin contract

Open **Admin > Lifetime** to check the shared counts, configure limits, enable or stop sales, and manage partner codes. Use the separate admin login. The account editor shows locked billing controls for accounts with a current lifetime order. Changes to offer and partner terms apply to new reservations.

- `GET /admin/api/lifetime` returns `{offer,defaults,cap,reserved,sold,codes}`. The defaults are form suggestions only. Reading this endpoint never creates a ledger or opens sales. The fixed cap is 100. Both pending and paid orders count toward each code's `used` value. Reversed sales stay counted. Account details expose `lifetime_state` when locked. Keep plan and limit controls read-only on these accounts.
- For a limit-only save, send `PUT /admin/api/lifetime/offer` with positive integers for `team_projects, pro_ai_daily, team_ai_daily`. Send the original `offer` as `expected_offer` to reject stale edits with 409. Omit `enabled` to keep closed or incomplete offers closed and valid open offers open. A concurrent stop takes precedence. Only after explicit confirmation, include both `enabled: true` and `confirm_enable: true` with the limits. An unconfirmed enable returns 400. Send `{"enabled":false}` to stop new sales. Changes preserve reserved terms and prior entitlements.
- `PUT /admin/api/lifetime/partner` replaces the configuration for one code. Send `code, partner, expires_at` (UTC ISO string), `cap` (1–100), optional `enabled` (default true), `discount_bps` (0–9999, default 1000) and `commission_bps` (0–10000, default 2000). Codes are case-insensitive, 1–48 letters, numbers, underscores or hyphens. The partner cannot change. Send the full configuration to disable a code.
- `GET /admin/api/lifetime/sales.csv` returns one row per reservation or sale, including Stripe references and cumulative refunds and disputes. Review by order ID and currency. Reconcile differences from prior exports manually. Exclude pending orders, pending refunds and review rows from settlement. A dispute puts the commission on hold. A win restores it subject to refunds. A loss reduces retained proceeds. Split partial reversals proportionally across tax and discounted subtotal. Round discount, retained subtotal and commission to the nearest minor unit, half up. No payouts run.
- `POST /admin/api/lifetime/release` accepts `{"id":"<order ID from CSV>"}` in the original region. Use after the one-hour reservation deadline if no expiry webhook arrived. Stripe must confirm expiry without payment or show no matching session for an unbound create attempt. Completed or uncertain payments remain held. Retry signed events after resolving any verification failure.

The owner status endpoint reports a current order through the owner's lifetime order reference. A settled full refund, lost dispute or released hold clears that reference. Use the sales CSV to verify the result of a reversal. An empty owner status cannot identify the reason a prior order disappeared. Delayed payments use the pending state.

## Local checks and ongoing costs

Run `pnpm exec node --test --test-force-exit test/lifetime.test.js test/signup-verification-email.test.js test/ai-daily-limit.test.js test/byo-ai-service.test.js` and `pnpm test`. The optional real transaction test needs `STREAMIENT_BILLING_INTEGRATION=1` and `MONGO_URI` for an isolated 127.0.0.1 replica set. It creates and drops its own random test database. Stripe is simulated. Never use a shared or development database.

Run `node test/lifetime-ui.playwright.js` with Chrome and Playwright installed. Set `PLAYWRIGHT_MODULE` to the installed module path if it is outside the worktree. The browser fixtures cover signup intent, quotes, checkout, status and admin actions at desktop and mobile widths. Fixture responses intercept checkout and admin writes.

BYOK covers hosted model calls through the key resolver in `byo_ai_service.js`, including conversational search. Typesense still embeds indexed chunks and semantic queries with the 384-dimensional multilingual E5 model in `modules/typesense.js`. MongoDB records and queues, search indexes, backups, network transfer, uploads, screenshots, sync, reindexing, and crawler retries remain platform work. The default 100-page crawl step and 25-page index batch in `modules/crawler.js` bound individual operations. They do not cap a site's total size. The pilot enforces projects, seats and daily AI workflows. Review aggregate storage, indexing and crawl budgets before launch. No measured per-workspace cost is available from these code paths.

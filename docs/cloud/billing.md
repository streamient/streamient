---
title: Streamient Cloud Pricing and Billing
description: "Compare Streamient Free, Pro, and Team plans. Check workspace limits, start a seven-day Team trial, and manage payments and invoices in Stripe."
---

# Streamient Cloud Pricing and Billing

Open **Settings > Subscription** to check your workspace's plan, limits, and prices.

| Plan detail | Free | Pro | Team |
|---|---|---|---|
| Monthly price (USD / EUR) | $0 / €0 | $15 / €15 | $45 / €45 |
| Annual price (USD / EUR) | $0 / €0 | $150 / €150 | $450 / €450 |
| Projects | 1 | 10 | Unlimited |
| Members, including the owner | Unlimited | 3 | Unlimited |
| MCP, plugins, decisions, checkpoints | Included | Included | Included |
| AI workflows per day | 25 | 100 | 300 |
| Two-way Git and Obsidian sync, scoped access tokens | No | Yes | Yes |
| Memory Health (planned) | Basic | Full | Full |
| White-labeling | No | No | Yes |

Prices are per workspace. Annual plans are paid upfront. Free has no expiration.

## Daily AI limits

The daily allowance is shared across everyone in your workspace. On Free, workflows that use your own API key count toward the allowance. On Pro and Team, those workflows are exempt from the daily limit. Short-term request rate limits and your provider's own limits still apply.

These are default allowances. Hosted operators can configure defaults in `config.plans` and set overrides for individual workspaces in Admin. In the API, `AI_DAILY_LIMIT` means your workspace reached its daily cap.

## Team trial

[Confirm your email](./account) to keep your Free workspace active. If your workspace is eligible, the owner can select **Start 7-day Team trial** under **Settings > Subscription**. Each workspace can try Team once without a credit card.

Streamient sends reminders 3 days and about 24 hours before the trial ends. Your workspace returns to Free automatically if you let the trial expire. Your saved data stays in place.

## Upgrade and manage payments

1. Sign in as the workspace owner and open **Settings > Subscription**.
2. Choose Pro or Team and select monthly or annual billing. Complete payment in Stripe Checkout.
3. Return to Streamient to check your plan. Select **Manage subscription** to change plans, update a card, resolve an overdue payment, or download invoices.

Pro is available to workspaces with at most 10 projects and 3 members, including the owner. Only the owner can manage billing in a signed-in browser session. If your plan is managed separately, contact support.

Reopening an unfinished checkout for the same plan and billing interval can reuse the payment session. Your workspace stays on its current plan until Stripe confirms payment. You can close Checkout and check **Settings > Subscription** later.

## Cancellation

Select **Manage subscription** to cancel in Stripe. Your paid plan stays active through the end of the billing period and your workspace then returns to Free. Your existing data stays in place. You can keep using your projects. To create another project, reduce your project count below the limit or upgrade again.

You can also [export your data](/guide/settings) or move to a [self-hosted installation](/selfhosted/).

---
title: Streamient Cloud Pricing and Billing
description: "Compare Streamient Free, Pro, and Team plans. Check workspace limits, founding lifetime plans, seven-day trials, and payments and invoices in Stripe."
---

# Streamient Cloud Pricing and Billing

Open **Settings > Subscription** to check your workspace's plan, limits, and prices. The table covers Free and recurring subscriptions.

| Plan detail | Free | Pro | Team |
|---|---|---|---|
| Monthly price (USD / EUR) | $0 / €0 | $15 / €15 | $45 / €45 |
| Annual price (USD / EUR) | $0 / €0 | $150 / €150 | $450 / €450 |
| Projects | 1 | 10 | Unlimited |
| Members, including the owner | 1 | 3 | Unlimited |
| MCP, plugins, decisions, checkpoints | Included | Included | Included |
| Built-in AI workflows per day | 25 | 100 | 300 |
| Two-way Git and Obsidian sync, scoped access tokens | No | Yes | Yes |
| [Project activity](/guide/activity) | No | Yes | Yes |
| [Memory Health](/guide/memory-health) | No | Yes | Yes |
| White-labeling | No | No | Yes |

Prices are per workspace. Annual plans are paid upfront. Free has no expiration.

Free includes one project and one member, the owner. These limits apply to new and existing Free workspaces that use the standard limits. If your workspace is at or above a limit, existing members keep access and existing projects stay available. To add a project or member, bring the corresponding count below the limit or upgrade.

A trial or plan change applies the new plan’s defaults to standard limits. Workspace-specific limits carry over, including limits set to zero for unlimited usage.

## Founding pilot workspaces

Pro and Team share 100 places per hosting region. The pilot starts with US-hosted workspaces in USD. EU-hosted workspaces will have their own 100 places in EUR when EU hosting opens. A pending checkout reserves a place. Paid places stay counted after a refund or lost dispute. There is no automatic second batch.

| Founding offer | One-time price before tax | Active projects | Members including owner | AI workflows per workspace per UTC day |
|---|---|---|---|---|
| Pro | $199 or €199 | 10 | 3 | 1,000 |
| Team | $599 or €599 | 20 | 10 | 5,000 |

These are the starting limits for new offers. Check the terms in **Settings > Subscription** before checkout. Your reservation keeps the limits you accepted. AI workflows in the app, through the API and through MCP count toward the same workspace allowance. It resets at midnight UTC.

A pilot signup starts on Free. Confirm your email, then open **Settings > Subscription** as the workspace owner. If sales are open and your workspace is eligible, **Founding lifetime plans** shows your region’s current USD or EUR price before tax and the limits for each offer. A current subscription or pending subscription checkout blocks the purchase.

Enter an optional partner code and select **Apply partner code** to see the discount and updated price. You can apply one code per purchase. Clear the field and apply again to return to list prices. Select **Continue to checkout** for your chosen lifetime plan when you are ready to pay the one-time price.

Use **Refresh lifetime status** to check a pending payment. **Resume checkout** appears only while Stripe confirms that your original checkout is open and unpaid, even after sales stop. If Stripe never created a checkout, **Retry checkout** lets you try again on the same terms while sales are open and more than 30 minutes remain on your reservation. If payment is processing or the session expired, refresh to check the status. Closing Checkout leaves your reservation in place until Streamient verifies expiry and payment status.

After payment verification, the workspace gets the selected plan’s features. Add your own OpenAI or Gemini key in [Settings > AI](/guide/settings#ai-provider-keys) to run AI workflows. Your provider bills you directly. Removing the last key stops those workflows. Streamient does not supply a backup key.

A full refund or lost dispute ends pilot access. Access pauses during a dispute. A partial refund alone leaves access in place. Your data stays in the workspace. These terms apply only to the pilot.

## Choose a plan at signup

[Start on Free](https://app.streamient.com/signup) or choose a seven-day Pro or Team trial and your preferred billing interval below.

| Plan | Monthly | Annual |
|---|---|---|
| Pro | [Pro monthly](https://app.streamient.com/signup?plan=pro&interval=month) | [Pro annual](https://app.streamient.com/signup?plan=pro&interval=year) |
| Team | [Team monthly](https://app.streamient.com/signup?plan=team&interval=month) | [Team annual](https://app.streamient.com/signup?plan=team&interval=year) |

Confirm your email within 24 hours to start the trial. Streamient saves your billing interval for **Settings > Subscription** if you decide to subscribe.

## Daily AI limits

Everyone in your workspace shares the daily allowance for Streamient’s built-in AI. The allowance resets at midnight UTC. Pro and Team trials use the allowance for the selected plan. The API returns `AI_DAILY_LIMIT` when you reach the cap.

**On Free, recurring plans and standard trials, your own key bypasses the daily AI allowance.** Add an OpenAI or Gemini key in [Settings > AI](/guide/settings#ai-provider-keys). You can use it even after you reach the daily limit. Your provider bills you directly. Provider limits and Streamient’s short-term rate limits still apply.

### Administration

In **Admin > Settings > AI limits**, enter the daily Pro and Team allowances. Saving applies the new limits to existing and new workspaces that use the plan defaults. A workspace keeps its custom limit even if it matches the current plan default. Resubmitting that limit through the admin API preserves it.

Open **Admin > Accounts > Edit** to review usage for the current UTC month. One workflow can make several model calls. The report separates workspace keys from Streamient keys. Provider charges appear in USD when available. For other calls, Streamient estimates costs from the model’s rates and reported token counts. Calls with insufficient data appear under **Cost unavailable**. The report excludes customer-paid API calls from Streamient spend.

## Seven-day trials

Project activity and Memory Health require a paid subscription or an active Pro or Team lifetime plan. Starting a trial on Free leaves both features locked.

[Confirm your email](./account), then open **Settings > Subscription** and select **Start 7-day Pro trial** or **Start 7-day Team trial**. An eligible workspace can start one trial. Only the owner can start it, and no card is required. To choose Pro, your workspace must have at most 10 active projects and 3 members, including the owner.

Streamient sends reminders 3 days and about 24 hours before the trial ends. Your workspace returns to Free automatically if you let the trial expire. Your projects, data, and members stay in place. Streamient charges you only if you choose a paid plan and complete checkout.

## Upgrade and manage payments

1. Sign in as the workspace owner and open **Settings > Subscription**.
2. Choose Pro or Team and select monthly or annual billing. Complete payment in Stripe Checkout.
3. Return to Streamient to check your plan. Select **Manage subscription** to change plans, update a card, resolve an overdue payment, or download invoices.

To start Pro checkout, your workspace must have at most 10 active projects and 3 members, including the owner. If a downgrade leaves you above a limit, you keep existing projects and members. You can add more once you are below that limit. Only the owner can manage billing in a signed-in browser session. If your plan is managed separately, contact support.

Reopening an unfinished checkout for the same plan and billing interval can reuse the payment session. Your workspace stays on its current plan until Stripe confirms payment. You can close Checkout and check **Settings > Subscription** later.

## Cancellation

Select **Manage subscription** to cancel in Stripe. Your paid plan stays active through the end of the billing period and your workspace then returns to Free. Existing members keep their access to your projects and data. Free limits apply to new projects and members.

You can also [export your data](/guide/settings) or move to a [self-hosted installation](/selfhosted/).

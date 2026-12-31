---
title: Streamient Cloud Account
description: "Create and manage a Streamient Cloud account with email/password or magic-link login, team invitations, workspace switching, and profile settings."
---

# Account

## Signup, invites, and login

[Sign up for Streamient Cloud](https://app.streamient.com/signup) with your name and email address. You can use your Free workspace right away. No credit card is required.

If you [choose Pro or Team](./billing#choose-a-plan-at-signup) when you sign up, confirm your email to start your seven-day trial. You can confirm on another device. If you subscribe later, your chosen billing interval appears in **Settings > Subscription**.

To stay on Free before you confirm, submit the [Free signup form](https://app.streamient.com/signup) again with the same email in the browser where you signed up. Your original confirmation link still works.

**Confirm your email within 24 hours.** Open the link in your email and confirm the address. Until you do, the workspace shows your deadline. Select **Resend email** if needed. You can request a message once a minute. The deadline stays the same.

You can confirm in another tab and return to your draft. You can save it even if your subscription details are still loading. If you confirm on a different device, leave the draft open. Sign in with a magic link in a new tab of the original browser, then return to your draft and save it.

Confirm your address before inviting teammates, managing security, connecting apps or changing your subscription. If time runs out, Streamient deactivates your login and keeps your workspace data. Request a magic link on the sign-in page to confirm your address and regain access.

When you return to the original tab after confirmation, the project creation control and trial indicator update for your workspace. If **Settings > Subscription** is open or still loading when you confirm, the available plans update automatically. If they fail to load, select **Retry loading subscription**. The workspace owner can start a [7-day Pro or Team trial](./billing) without a card.

Account owners and admins can add teammates directly from **Settings > My Team** when the workspace has room. The owner occupies one member seat. See [Cloud plan limits](./billing).

If the mail server rejects a replacement password reset or email confirmation message, your previous link stays valid until you use it or it expires.

## Sign in on mobile

Choose the region that matches the address you use in your browser, then tap **Sign in**.

- **United States** for `app.streamient.com`
- **Europe** for `app.streamient.eu`

The app selects **United States** the first time you open it and remembers your last server. If your team hosts Streamient, open **Advanced**, enter your server's HTTPS address, then tap **Sign in**.

If you chose the wrong server, close the sign-in window. On Android 13 or earlier, tap **Cancel sign-in** after you return to the app. Choose the correct server and tap **Sign in** again.

## Multiple accounts

One login can belong to more than one account.

- Use the account switcher in the top-right navbar to change the active account
- The active account determines which projects, notes, memories, URLs, and team you are viewing
- New content is saved into the currently active account

## Profile & Settings

Manage your personal settings at **Settings > Profile**, **Settings > Security**, and **Settings > Access Tokens**:

- Display name
- Email address
- Password reset
- Two-factor authentication (TOTP)
- Passkey registration (WebAuthn)
- Signed-in sessions, with revoke one or sign out all others
- Personal access tokens
- OAuth connected apps and client registration

## Roles and limited settings

Team roles control which account-level settings are visible.

- **Owners/Admins** can manage **My Team**, **Search Index**, **Export**, and **Activity Logs**
- **Members** can still use the core product plus **Profile**, **Security**, **Access Tokens**, and **Usage**

## API Tokens and OAuth

Generate personal access tokens at **Settings > Access Tokens**. The same page also includes an **OAuth** tab for connected apps and pre-registered OAuth clients.

Tokens are used for:

- REST API access (`Authorization: Token <access_token>`)
- MCP authentication for connected AI tools (`ACCESS-TOKEN` env var, `access-token`, or `Authorization: Bearer` header)

Tokens do not expire. You can revoke them at any time from the settings page.

For OAuth-capable MCP clients, Streamient asks for approval on a themed consent screen. Confirm the requesting app, account, and requested access before approving. Previously approved apps can be reviewed or revoked from the **OAuth** tab.

## Usage & Limits

View your current workspace usage at **Settings > Usage**:

- Notes count
- Memories count
- URLs count
- Storage used

Usage limits depend on your [billing plan](/cloud/billing).

## Delete account

Owners can permanently delete the account from Settings > Subscription. See [Delete your account](./account-deletion) for eligibility and what is removed.

## Change your email address

In **Settings > Profile**, enter your new address and save. Streamient sends a confirmation link to that address. Your current address remains active until you open the link and confirm while signed in to the same account.

The link expires after 15 minutes and works once. A new request replaces the previous link. An address already used by another account cannot be selected. `PUT /profile` returns `email_change_pending: true` when confirmation is required; `user.email` remains the current address.

---
title: Streamient Cloud Account
description: "Create and manage a Streamient Cloud account with email/password or magic-link login, team invitations, workspace switching, and profile settings."
---

# Account

## Signup, invites, and login

Create your Streamient Cloud account at [app.streamient.com](https://app.streamient.com). You can sign up with:

- **Email & Password** — Standard registration
- **Magic Link** — Passwordless login via email

Open the confirmation link in your email and confirm your account. If a new signup attempt fails to send the email, you can still use your previous link until it expires. After confirmation, you can create projects, store knowledge, and connect AI tools.

On Streamient Cloud, new accounts start with a 7-day free trial after email confirmation. No credit card is required to start the trial.

Account owners and admins can also invite teammates from **Settings > My Team**. Accepting an invite adds that user to the existing account — it does not create a separate copy of the workspace.

If the mail server rejects a replacement password reset or email confirmation message, your previous link stays valid until you use it or it expires.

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

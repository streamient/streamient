---
title: Streamient Settings Guide
description: "Configure your Streamient profile, security, team, access tokens, AI provider, white-label options, search, usage, exports, activity logs, and subscription."
---

# Settings

Access settings from the gear icon in the navigation bar. Each section is described below.

## Profile

Edit your personal information:

- **Name** — Your display name, shown in the navigation bar and chat avatars
- **Email** — Your account email address
- **Timezone** — Select your timezone for date/time display throughout the app

## Accounts and teams

Streamient supports multi-account membership.

- Owners and admins can add teammates from **Settings > My Team**, subject to [Cloud plan limits](/cloud/billing).
- Accepting an invite adds you to that shared account
- If your login belongs to multiple accounts, use the account switcher in the navbar to change the active account
- Projects, saved content, usage, exports, and team management all follow the active account

## Managani tracking

When your administrator enables Managani, Streamient reports which feature and section you use in the signed-in web app. For example, opening **Settings > Security** reports the settings feature and security section. Opening a record uses a fixed interaction label so its title stays out of that label.

Focusing or changing an eligible field reports its feature and section. The event excludes field values. Passwords, files, and credential fields, including newly generated API tokens, are excluded from field tracking. If the widget is still unavailable after 30 seconds, Streamient discards its pending events.

On hosted accounts, Streamient signs the billing details for the workspace you are using. An active trial is reported with its selected plan. Self-hosted installations omit hosted billing status.

## Security

Manage your account security with these options:

### Reset Password

Generate a new random password. Copy it before closing the dialog — it cannot be retrieved afterwards.

### Two-Factor Authentication (2FA)

Enable or disable TOTP-based two-factor authentication. When enabled, you'll need an authenticator app (like Google Authenticator or Authy) to sign in. To replace an enabled authenticator, first disable it with a current verification code.

### Passkeys

Register WebAuthn passkeys for passwordless authentication. You can add multiple passkeys (hardware keys, biometrics, etc.) and remove them individually.

### Sessions

See every browser where you are signed in. Each entry shows the browser and operating system, the IP address, when you signed in, and when the session was last active. Your current browser is marked **This device**.

- Select **Revoke** to sign out one browser.
- Select **Sign out all other sessions** in the Sessions header to sign out every browser except the one you are using.

Signing out revokes the current browser session. Revoking a session signs that browser out on its next request and disconnects its live updates, including connections that were still signing in. Apps connected through OAuth and personal access tokens are not sessions. Manage them under **Settings > Access Tokens**.

### Mobile sessions and uploads

Download Streamient from the [App Store](https://apps.apple.com/app/id6800445223) for iPhone and iPad or from [Google Play](https://play.google.com/store/apps/details?id=com.streamient.mobile) for Android. You can also select **Download mobile apps** in the web app on your computer to scan the QR code for your device.

If the mobile app cannot load your account, select **Retry** to reconnect with the same session. Choose **Sign out** to switch accounts. Once the list loads, open a record to read the full text behind its preview.

The app checks for new records when Git sync finishes and again when it reconnects. On reconnect, it also checks loaded records for permanent deletions. Imported records keep their original Git dates, so an older file can appear farther down the list.

While offline, you can open a project or filter you loaded earlier. If the app has no cached records for that view, it waits for a connection and retries when you reconnect.

If you delete or move the last visible record, choose **Load more** to see the next page when one is available.

In the mobile app, choose **Settings > Refresh data** to reload your projects and the records in the selected project.

Open **Settings** to sign out. Signing out clears the current account's records, chat, search results, and upload tray from the app. Saved upload progress belongs to the account and server that started it.

Use **Advanced > Custom server URL** on the sign-in screen to connect to a self-hosted server. The app remembers the new server after sign-in succeeds. Canceling sign-in keeps the previous server selection.

Temporary connection or server failures keep your session available. Retry an interrupted upload from the upload tray; the app checks its progress before resuming. You can close a record while it loads, and its delayed response will not reopen it.

## Access Tokens

Create and manage API access tokens. The Access Tokens screen now includes two tabs:

- **Access Tokens** — Personal API tokens for the REST API and MCP setups
- **OAuth** — OAuth client registration and connected-app management for HTTP MCP clients

Tokens are used to authenticate with:

- The **REST API** for programmatic access
- The **MCP Server** for connecting LLM clients like Claude Desktop

To create a token:

1. Enter a descriptive name (e.g., "MCP Server", "CI Pipeline")
2. Click Create
3. Copy the generated token — it is shown only once

On Pro, Team, an active Pro or Team trial, or a self-hosted installation, choose **Read knowledge in this workspace only** for integrations that only need to read and search your library. See [API authentication](/api/authentication) for details.

Existing tokens are listed with their names and creation dates. You can revoke any token at any time.

## OAuth

Use the **OAuth** tab under **Settings > Access Tokens** to:

- Review authorized apps connected to your account
- Revoke previously authorized apps
- Create and manage pre-registered OAuth clients for MCP HTTP integrations

Revoking a connected app invalidates its unused authorization codes and refresh tokens. The app must obtain your consent again before reconnecting.

When an MCP client asks for OAuth access, Streamient presents a consent screen before issuing tokens. Review the app name, the active account, and the requested access before choosing **Allow access**. Technical OAuth values such as the client ID, redirect URI, and MCP resource are available under **App details** on the consent screen.

## Role-based visibility

Some settings are available only to account owners and admins.

- **Visible to all members:** Profile, Security, Access Tokens, Usage
- **Visible to owners/admins only:** My Team, Search Index, Export, Activity Logs

Members can still create and manage projects, notes, memories, URLs, and MCP/API credentials inside the accounts they belong to.

## AI provider keys

Save an OpenAI or Gemini key in **Settings > AI**. If you save only one key, Streamient uses that provider for all AI requests. Your provider bills you directly. Short-term rate limits still apply.

On Free, standard trials and recurring plans, using your key removes the [daily AI limit](/cloud/billing#daily-ai-limits). Clear your last key to return to managed AI.

On [Lifetime plans](/cloud/billing#founding-pilot-workspaces), your key is required. The workspace limit resets at midnight UTC. Clearing the last key stops AI workflows.

## White-labeling

Workspace owners and admins on Team, an active Team trial, or a self-hosted installation can manage branding and custom domains in **Settings > White-label**.

## Search Index

Owners and admins can rebuild the search index from this section.

If results look incomplete, click **Reindex All My Data** and confirm. You can keep searching while Streamient updates the index. Results may be incomplete until the update finishes. Previously crawled pages stay available.

## Export

Owners and admins can start account exports from **Settings > Export**. Exports include active notes, memories, URLs, and emails; records in trash are excluded.

Download your export from Settings within 24 hours of completion. Cleanup removes expired archives and abandoned files independently of newer exports. If the notification email fails, Streamient retries with longer intervals between attempts. Delivery stops after eight attempts or when the export expires, whichever comes first. If the archive goes missing before a retry, the export fails. Start a new export from **Settings > Export**.

## Usage

View your storage usage dashboard showing total counts of:

- Notes
- Memories
- URLs
- Projects

:::tabs
== Cloud
## Subscription

Manage your plan from **Settings > Subscription**. See the [Billing](/cloud/billing) guide for plans, trials, and invoices.

== Self-Hosted
The Subscription section is not available on self-hosted installations.
:::

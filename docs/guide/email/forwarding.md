---
title: Forward Email into Streamient
description: "Forward email into a Streamient project with its unique address, then verify stored messages, attachments, threading data, and searchable content."
---

# Forwarding Email

Forwarding stores email in a Streamient project.

## Forwarding Address

Each project has an address:

```
<project-id>@<email-forward-domain>
```

Open the project settings page, copy the **Email forwarding** address, and point your mail provider or inbound email service at it.

## Forward shared content from a phone

Open Streamient and sign in so the share sheet can offer your projects. In another app, tap **Share**, then **Email forwarding**. On Android, the share sheet may group this option under **Streamient**. On iOS, look in the share sheet’s actions list.

Choose a project and review the recipient and shared content in the email draft before tapping **Send**. The iOS share action requires an account configured in Apple Mail. To forward an entire message when your mail app only shares selected text or an attachment, use the mail app’s **Forward** command with the project address.

Inside Streamient, tap **+** and choose **Email to Streamient** to start an email to the current project. The copy button beside it copies the project’s forwarding address.

## What Happens

1. Streamient checks the recipient domain against `EMAIL_FORWARD_DOMAIN`.
2. The local part is matched to a project ID.
3. The email is parsed, sanitized, stored, threaded, and indexed.
4. If the project email filter matches the sender or subject, the email is stored in trash.

Forwarding does not triage or reply. Use Mailtwine for mail workflows.

## Alternatives

- Browser extension: store the message you are viewing.
- API: `POST /api/v1/emails` with a project ID.
- MCP: `ingest_email`.

---
title: Forward Email into Streamient
description: "Find your project’s forwarding address in Emails, copy it to your mail app, and forward messages and attachments to Streamient for search."
---

# Forwarding Email

Forwarding stores email in a Streamient project.

## Forwarding Address

Each project has its own forwarding address in the format `<project-id>@<email-forward-domain>`.

1. Open **Emails** in the project where you want to save the message.
2. Select **Import**, then **Copy address**.
3. In your mail app, open the message and choose **Forward**.
4. Paste the address into **To** and send the message.

You can also use this address in your mail provider’s forwarding rules.

Account owners and admins can select **Advanced settings** in the import dialog to review the project’s email filter. Matching messages go to Trash.

## Forward shared content from a phone

Open Streamient and sign in so the share sheet can offer your projects. When sharing a whole email message (such as a file identified as an email message), tap **Share**. On Android, open **Streamient** and choose **Email** to compose a message or **Add** to save the item directly. On iOS, choose **Email to Streamient** in the actions list to compose a message or **Streamient** in the apps row to save the item directly.

For URLs, selected text, notes, and PDFs, choose **Add** on Android or **Streamient** on iOS. If an Android app shares an unspecified file type, Android may also list **Email**. Streamient checks for a whole email before opening a draft.

When sharing a whole email, choose a project and review the recipient and shared content in the email draft before tapping **Send**. The iOS share action requires an account configured in Apple Mail. To forward an entire message when your mail app only shares selected text or an attachment, use the mail app’s **Forward** command with the project address.

Inside Streamient, tap **+** and choose **Forward email** to see the current project’s address. Tap **Copy address**, open the original message in your mail app, tap **Forward**, and paste the address into **To**.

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

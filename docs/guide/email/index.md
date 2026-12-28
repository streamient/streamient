---
title: Streamient Email Storage and Search
description: "Store email as searchable Streamient project context through forwarding, browser capture, API, or MCP, with attachments, headers, labels, and thread metadata."
---

# Email Storage

Streamient stores emails as searchable project context alongside notes, memories, and URLs. It does not triage, draft, send replies, or manage outbound identities. Those workflows live in Mailtwine.

## Duplicate Messages

Message-ID duplicate detection is scoped to the active account. The same email can be stored independently in different accounts. In the same project, a repeat delivery keeps the original body, mailbox, labels and trash status. Use an explicit edit to change the message. If the same message belongs to another project in your account, the API returns `409 email_already_exists`.

If an MCP retry finds the message in Trash, you get `409 email_in_trash`. Restore the original message in Streamient to use it again.

For raw messages without a Message-ID, Streamient compares the original message bytes. Changing those bytes can produce a new message.

## Move multiple emails to Trash

In **Emails**, select the messages you want to remove. **Select all** checks the messages on the page. If the project has more messages, use the link that shows the full count to select them all.

Choose **Delete** and keep the page open. The progress bar shows how many emails Streamient has moved to Trash out of the total you selected. It updates after each batch of up to 25 emails.

If Streamient reaches a request limit, the progress bar shows how long it will wait before trying that batch again. It retries up to twice.

If you try to leave while deletion is in progress, Streamient asks whether to continue. This includes using **Back** or **Forward** to return to Settings. If you use either button while the question is open, your answer applies to the last page you chose.

Choose **Keep deleting** to stay on Emails. If a message could not be moved, it stays selected so you can retry. Choose **Stop and leave** to stop sending more batches. The current batch may still finish. Emails already moved to Trash stay there.

If the connection drops, the last batch may still finish. Check the email list and Trash before you try again.

## What Streamient Keeps

- Project-scoped email ingest by forwarding address, browser extension, API, or MCP.
- Sanitized email body, attachments text, headers, mailbox, labels, and threading metadata.
- Typesense search and AI Chat search context.
- `GET /api/v1/emails`, `/emails/search`, `/emails/:id/thread`, and storage CRUD.

## Mailtwine

Use Mailtwine for mail triage, summaries, reply suggestions, drafts, outbound send, labels, internal notes, sync providers, and mail-specific MCP tools. Mailtwine can store selected mail back in Streamient when a Streamient token is configured.

## Related

- [Parsing](/guide/email/parsing)
- [Forwarding](/guide/email/forwarding)
- [Emails API](/api/emails)

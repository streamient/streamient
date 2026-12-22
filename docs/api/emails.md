---
title: Streamient Email API
description: "Store, list, search, thread, update, and delete project email records through the Streamient API, with clear boundaries for Mailtwine-only workflows."
---

# Emails API

Streamient email APIs store and search project email records. Triage, drafts, replies, internal notes, outbound identities, and sync providers are Mailtwine features.

## Endpoints

```
GET    /api/v1/emails
GET    /api/v1/emails/ids
POST   /api/v1/emails
GET    /api/v1/emails/:id
GET    /api/v1/emails/:id/thread
PUT    /api/v1/emails/:id
DELETE /api/v1/emails/:id
POST   /api/v1/emails/search
POST   /import/email
```

## Read a thread

Use `GET /api/v1/emails/:id/thread?mcp=true&page=1&limit=20` to get summaries in `thread.emails`. Request up to 50 messages per page. Check `thread.has_more` before requesting the next page. Fetch a message by ID to read its body. Without `mcp=true`, the endpoint returns the full thread as an array.

## Ingest

`POST /api/v1/emails` accepts:

```json
{
	"project": "PROJECT_ID",
	"raw_email": "From: sender@example.com\nSubject: Hello\n\nBody"
}
```

or:

```json
{
	"project": "PROJECT_ID",
	"parsed_email": {
		"message_id": "<message@example.com>",
		"from": "sender@example.com",
		"to": "project@example.com",
		"subject": "Hello",
		"text": "Body"
	}
}
```

## Move a large selection to Trash

For specific emails, send up to 25 IDs at a time to `POST /api/v1/batch/delete`. Include `type: "emails"`, `ids` and an `expected_updated_at` map keyed by ID.

To select all emails in a project, call `GET /api/v1/batch/count?type=emails&project=PROJECT_ID`. Review the count before deleting.

1. Send `type: "emails"`, `all: true`, `paged: true`, `filterProject` and the returned `count`, `selected_at` and `selection_token` to `POST /api/v1/batch/delete`. Use the same project ID. Set `visible_ids` to an empty array if you only need counts.
2. Add each response's `success_count` to the number moved to Trash. Check `failed_count` separately.
3. If the response includes a nonempty `next_cursor`, send it as `cursor` with the same selection. Each request processes up to 25 emails. Stop when `next_cursor` is null.

If a response is lost, review the remaining emails before starting a new selection.

## Search

Use `POST /api/v1/emails/search` for Typesense search over subject, participants, body text, and attachment text.

## Forwarding

`POST /import/email` is the public forwarding endpoint. The recipient must be `PROJECT_ID@EMAIL_FORWARD_DOMAIN`. It stores matching email in the project and applies the project email filter as a trash rule.

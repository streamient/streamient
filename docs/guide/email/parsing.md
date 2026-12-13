---
title: How Streamient Parses Email
description: "Learn how Streamient parses RFC822 or provider JSON email, sanitizes HTML, extracts attachments, preserves thread headers, and indexes searchable content."
---

# Email Parsing

Streamient parses email into a stored project record before indexing it.

## Accepted Input

- `raw_email`: full RFC822 source parsed with `mailparser`.
- `parsed_email`: provider JSON with fields like `from`, `to`, `subject`, `text`, and `html`.

## Stored Fields

- `message_id`, `references`, `in_reply_to`
- `from`, `to`, `cc`, `bcc`, `subject`
- `text_content`, sanitized `html_content`
- `attachment_text_content`
- `mailbox`, `labels`, `project`

## HTML

HTML is sanitized before storage. Remote image URLs are moved to `data-st-remote-src` and `html_content_has_remote_images` is set so clients can choose whether to load them.

## Attachments

Attachments up to 50 MB are processed for text extraction when supported. If a sender labels a PDF as a generic binary file, Streamient checks the file signature to identify the format. Extracted text is stored on `attachment_text_content` and indexed for search.

## Deduplication and threads

`Message-ID` is the primary dedupe key. Threads are reconstructed from `In-Reply-To` and `References`, and the thread can be read with `GET /api/v1/emails/:id/thread`.

Streamient links replies to their parent messages even when the reply arrives first. If you correct a message reference, Streamient updates the links it created automatically. It preserves manual links and older links whose origin is unknown.

When you restore an email from Trash, Streamient uses its headers to reconnect it to messages in the thread. If you restore several messages together, you do not need to edit or save them again.

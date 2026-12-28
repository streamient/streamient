---
title: Import AI Conversations and Documents into Streamient
description: "Select ChatGPT or Codex excerpts, redact sensitive text and save searchable project notes. Learn how to import documents and share files from mobile."
---

# Import

Import existing documents into Streamient by dragging and dropping files onto the Notes page. Each file is converted into a new note with the extracted text content.

You can also import emails by forwarding JSON email payloads to Streamient. This is an alternative to using the email API directly.

## Import an AI conversation

Use **Notes → Import → AI conversation** in a browser. Check the workspace and select the destination project. Workspace members can read the notes you save. Your export stays on your device.

1. For ChatGPT, unzip the export on your device. Choose `conversations.json` or all numbered parts together, such as `conversations-000.json` and `conversations-001.json`. For Codex, choose one session `.jsonl` file.
2. Search by title or message text. Use **Show more conversations** to see the next 100 matches. Open one conversation. ChatGPT follows the current answer back through its parents. The preview skips ambiguous branches. Codex uses visible user and assistant messages and masks lines that contain recognized private paths.
3. Highlight text in a message and choose **Add excerpt**. With no text highlighted, this selects the whole message. You can select different passages from the same message.
4. Choose **Review excerpts**. Compare the original selection with **Text to save**. Remove sensitive details. The checks can miss secrets and personal information. Check the speaker, project and text yourself.
5. Label each passage **Decision candidate**, **Open task** or **Reference**. Choose **Save source notes**, or cancel to discard the preview.

Each confirmed excerpt creates a searchable note. The note identifies the speaker separately from the member who imported it. Use **Open source note** to check the evidence or copy its link. Search can take a moment to include a new note.

An excerpt cannot change a decision, update a task or authorize an action. If the importer flags a conflict, compare the excerpt with the current decision before choosing **Save as evidence only**. The decision stays in effect.

For example, if “Release Wednesday” moves to Friday, the importer flags a Wednesday release. If the team confirms that only the Support rehearsal moved, the release stays on Wednesday. A confirmation time such as 10:30 UTC does not set the release date.

For shifts, noon and midday mean 12 pm. Midnight means 12 am. If morning staff cover the entire Friday night shift, the importer still checks Friday night. The same applies if IT’s afternoon shift moves to Monday morning, even when the decision uses all caps.

If the Friday night shift moved to Monday morning, the importer checks Monday morning. It recognizes “it’s confirmed this shift was moved,” “it’s confirmed this was moved” and “it’s confirmed it was moved” with or without “that” after “confirmed.” If only IT’s afternoon shift moved, the importer still checks Friday night. The reason for the move doesn’t change the shift it checks.

To find a proposal and its follow-up work, select the project and ask a question such as “Why did the release date move and what remains open?” Check the cited notes against the current project decision before acting.

The receipt lists saved, skipped, conflicting and failed excerpts. A repeat import skips matching excerpts in the same project. If the text at the same source position changes, compare it with the saved note. Streamient leaves that note intact. Use **Retry failed** for interrupted items. If the receipt never appears, retry the same selection without changes. Some notes may already be saved. Discarding the selection leaves them in place.

Before closing the receipt, **Remove this import** moves unchanged notes from this import to Trash. It preserves edited and reviewed notes. Removed excerpts stay out of active search while the index catches up, even if you empty Trash. If undo requests overlap, each request counts only the notes it moved to Trash.

### Conversation file limits

Select up to 32 files totaling 64 MiB, with up to 10,000 conversations, 250,000 message records, 64 levels of JSON nesting and 100,000 characters per visible message. A save can contain up to 20 excerpts of 8,000 characters each and 50,000 characters in total.

Keep all numbered parts together. A gap in the sequence can be detected, but a missing last part may be impossible to identify. If the preview reports an incomplete or invalid export, select a complete copy. ZIP files, attachments, tool output and hidden instructions are excluded. The importer does not use an AI model.

## Supported Document Types

| Format | Extensions |
| ------ | ---------- |
| PDF | `.pdf` |
| Microsoft Word | `.docx` |
| Plain text | `.txt`, `.md`, `.rtf`, and other text-based files |

Convert older `.doc` files to DOCX or PDF before importing them. If a PDF contains only scanned images, use optical character recognition (OCR) to add searchable text first. Streamient rejects documents without extractable text.

## How to Import

1. Open the **Notes** page
2. Drag one or more files from your file manager onto the page
3. A drop overlay appears — release the files
4. Each file is uploaded, its text content extracted, and a new note is created automatically
5. The note title is set to the original filename

You can import multiple files at once. Each file becomes a separate note. The browser sends one file per request. If you call `POST /api/v1/notes/import` directly, send one non-empty file in the `file` field and the destination project ID in `project`.

## What Happens During Import

- **PDF files** — Text is extracted page-wise with bounded memory
- **Word documents** — Converted to HTML via `mammoth`, then plain text is extracted
- **Text files** — Read line by line, preserving paragraph structure

The extracted content is stored as both plain text (for search indexing) and HTML (for the note editor). All imported notes are indexed in Typesense for full-text and semantic search.

Plain text and PDF imports preserve text inside angle brackets, including email addresses and code such as `Map<Key, Value>`. If PDF extraction fails partway through, the import reports an error. Check that the PDF opens correctly and retry with a complete copy.

## Share from iOS and Android

Open the system share sheet and choose **Add to Streamient** on iOS or **Streamient** on Android. On iOS, tap **Done** and open Streamient. If you are signed out, sign in to review the item. Shared items stay on your device until you save or discard them.

Choose a project and review the item before saving.

- **Links** save as URLs.
- **PDFs and other supported documents** import as notes with extracted text.
- **Email** saves in the project's Emails tab on accounts with email access. Share an `.eml` file up to 20 MB, or choose **Import as email** on shared text and enter the subject and body.
- **Plain text** opens in the note editor.

## Mobile document uploads

Mobile imports send pieces of up to 4 MB to limit memory use. The server also accepts pieces of up to 20 MB from older clients. Each piece must match its SHA-256 checksum and the current upload offset. Interrupted uploads resume from the server's confirmed offset.

You can have up to four active document imports per account user. Streamient checks that the server has enough space to assemble the file. If storage is low, free up space on the server before retrying.

After the upload finishes, Streamient queues extraction. If queue insertion is interrupted, retrying completion or the server's recovery check queues the same attempt once. Recovery runs at startup and every 30 seconds. After processing fails, select **Retry** to start a new attempt. Streamient checks the existing upload first. A complete file can go straight back to processing.

Streamient removes its copied shared file after an import completes or you cancel it. Paused and failed imports keep their copy for retry. Your original file stays in place.

Renewing your sign-in keeps the current feed, connection, pending share, and draft open. Signing out clears the session's cached records.

If a large Word document reaches the extraction limit, the imported note includes a warning. Keep the original document for the complete text.

## Tips

- Large PDF files with scanned images (no selectable text) will result in empty notes — only text-based PDFs are supported
- Code files (`.js`, `.py`, `.sh`, etc.) are treated as plain text and imported as-is
- Imported notes are created in your currently selected project

## Email Forwarding

Configure your mail forwarder to post parsed email JSON to:

```text
POST /import/email
```

Forward emails to a project-specific address:

```text
PROJECT_ID@EMAIL_FORWARD_DOMAIN
```

For example, if `EMAIL_FORWARD_DOMAIN=email.streamient.com`, forward to:

```text
507f1f77bcf86cd799439011@email.streamient.com
```

The route accepts parsed email JSON with normal email fields:

```json
{
	"to": "507f1f77bcf86cd799439011@email.streamient.com",
	"from": "sender@example.com",
	"subject": "Project update",
	"text": "Email body text",
	"html": "<table><tr><td>Email body HTML</td></tr></table>",
	"message_id": "<message-id@example.com>",
	"references": "<previous-message@example.com>",
	"in_reply_to": "<previous-message@example.com>"
}
```

Streamient stores plain text for search and AI, and stores sanitized HTML separately for display. If a forwarded email has no plain text body, Streamient strips the HTML body and stores the resulting text fallback. Remote image URLs in stored HTML are blocked by default and can be loaded explicitly in the email viewer. Forwarding the same message again preserves its stored content, including any missing HTML. Attachments are ignored. Streamient rejects forwarded email unless the recipient domain exactly matches `EMAIL_FORWARD_DOMAIN`.

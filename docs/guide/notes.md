---
title: Streamient Notes Guide
description: "Create rich-text Streamient notes for ideas, meetings, and research, then organize them with tags, projects, links, search, and AI-assisted retrieval."
---

# Notes

Notes are rich-text documents for capturing ideas, meeting notes, research, or anything you want to write down and find later.

## What You Can Do

### Create & Edit

Click **New Note** to open the editor. Notes support rich-text formatting — headings, lists, bold, italic, code blocks, and more. Give each note a title and start writing.

When you edit a plain-text note created by an assistant, the editor opens with its saved text. Wait for the note to load before saving or deleting it.

If someone or an assistant changes the note while you edit, Streamient keeps your draft open. Copy your changes, reopen the latest version and apply the edits you still need.

### Editing on mobile

On mobile, editing a note preserves images and checklist items. Separate tags with commas and put double quotes around a tag that contains a comma, such as `"Paris, France"`. The editor locks the fields while it saves. If the save fails, you can edit your draft and try again.

You can edit plain-text notes created by an assistant on mobile. The editor opens with the saved text and line breaks. After you reconnect, the app removes deleted notes from your list in batches.

If another person saves or deletes the note while you edit, Streamient keeps your draft on the device. Copy your changes before reopening the latest version. Update the mobile app if it asks for a note version when you save.

Notes linked to Obsidian are read-only on mobile. Edit the original Markdown in Obsidian to preserve its formatting and metadata.

### Tags

Separate tags with commas. Use double quotes to keep a comma inside a tag. For example, `travel, "Paris, France"` creates two tags. Tags are also used by the [Knowledge Graph](/guide/graph) to automatically discover connections between items that share the same tags.

### Project Assignment

Every note belongs to a project. Opening a related note from another project and editing it keeps it in its original project. To move a note, select it in the list and choose **Move**.

When you select all notes, check the project and the total before you move, copy or delete them. New notes stay outside the selection. If someone changes a selected note, review its latest version and select it again before retrying.

### Search

Notes are indexed in Typesense for both full-text and semantic search. Search by exact keywords or by meaning — asking "deployment strategies" will find notes about "CI/CD pipelines" even if those exact words aren't used.

### Import Files

Drag and drop PDFs, DOCX documents, or plain text files onto the Notes page to create notes from existing documents. See the [Import guide](/guide/import) for supported formats.

### Links

Connect a note to other items — memories, URLs, or other notes. Open **Related**, search for an item, select it and click **Save**. If a link fails to save, click **Save** again to retry the failed changes. The note you already saved stays in place.

These manual links show up in the [Knowledge Graph](/guide/graph) alongside tag-based and semantic connections.

### Batch Operations

Select multiple notes using the checkboxes to move them between projects or send them to trash in bulk.

The sidebar updates the Trash count after you move or restore items. If you reach the request limit, Streamient keeps the last counts and retries automatically.

**Empty Trash** permanently removes items that were in the trash when you started. Items trashed during cleanup stay in the trash, including items you restored and trashed again. If search, graph or vault cleanup stops midway, Streamient retries the remaining work automatically.

### Browser Extension

Use the [Browser Extension](/guide/browser-extension/) to write a note from any webpage — or to save the current page as both a URL and a note in one click.

## How It Works

Notes store both HTML content (for the editor) and extracted plain text (for search indexing). When you create or update a note, it's indexed in Typesense with a vector embedding, making it searchable by meaning across the AI Chat, MCP tools, and the search bar.

All changes emit real-time events, so other open tabs or connected tools stay in sync.

The Notes list shows the most recently updated notes first. Saving an edit moves that note to its current position without reloading the list. Your selection, keyboard focus, and scroll position stay in place.

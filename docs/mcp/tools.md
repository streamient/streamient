---
title: Streamient MCP Tools Reference
description: "Reference all Streamient MCP tools for projects, notes, memories, URLs, emails, search, AI chat, crawling, tags, links, exports, Git sync, and task checkpoints."
---

# MCP Tools Reference

The full profile lists 50 tools when email and Git sync are enabled, plus two checkpoint tools when the connected API supports them. Pro and Team also have `read_project_activity` on supported connections. The public app profile lists 12. Read successful results in `structuredContent.data`.

Codex and Claude discover tools and parameters when they connect. Use the schema your client receives. Retrieval version 4 adds compact write responses, direct reads of matching URL and attachment passages, and pages of graph links. Version 5 adds bounded note, memory and email reads, retry keys, guarded deletes and email list cursors. Reconnect after a server upgrade to refresh the tool list.

If you cancel a search or chat in Codex or Claude, the server stops the pending request when the client sends a cancellation on the same connection or closes the HTTP request. Cancelling a write cannot undo a change that has already been saved.

## Project activity

Use **`read_project_activity`** on a full connection with read access to a Pro or Team workspace. Pass an explicit `project_id` from `list_projects`. The result contains `project_id`, `events` and `next_cursor`. To read older entries, pass the same `project_id` and the returned value as `cursor`. Stop when `next_cursor` is null.

[Activity](/guide/activity) combines decision versions and the latest checkpoint for each task. A decision event describes the change at that time. Check `state` and reread the current decision before acting. The public app profile and scoped knowledge tokens cannot read this timeline.

## Task checkpoints

Use the full MCP connection. Each call requires the explicit project ID. Checkpoints are visible to people with read access to that Streamient project. They are discovered directly and do not wait for indexing.

- **`read_checkpoint`** takes either `query` (a short title or key phrase) or `task_key` (the exact key). A phrase returns up to five candidates with `has_more`. Narrow the phrase if needed. A key returns the current snapshot, or `checkpoint: null` for an unused key.
- **`set_checkpoint`** requires write permission. Reuse `task_key` and pass the current `expected_version`, or 0 to create. The snapshot takes `title`, `stage` (`milestone`, `handoff`, `approval_pause`, or `completion`), `verified_work`, `delta`, `blockers`, `do_not_repeat`, `next_step`, `references`, and `decision_keys`. The snapshot is limited to 4096 UTF-8 bytes. The two lists each accept up to eight entries.

To link a task to a decision, include its key in `decision_keys`. To show a related record for the current decision, add `note:<id>` or `memory:<id>` to `references`. Use the 24-character record ID from the same project. Other references, such as a commit or a test result, appear as text in the checkpoint.

One current snapshot is stored per tenant, project and key. Verify the receipt's ID, project, task key and version. If delivery is uncertain, retry the identical request. An unchanged current snapshot can return `deduplicated: true` without creating a revision. If the server reports `checkpoint_conflict`, reread and reconcile before saving again. Use `read_decision` with each applicable decision key and the same project. Current decisions and checkpoints convey context. Acting still requires the applicable authorization.

## Search and follow-up reads

On the full profile, start with `search_knowledge` and a specific query. On the public app profile, use [the note and memory tools](/mcp/agents#find-a-symbol). Set `project_id` to stay within a project. Read the relevant hits before running another search. For example, to find a function by name in a project's notes and memories, use the following arguments.

```json
{"query":"getIndexedPage","project_id":"0123456789abcdef01234567","types":["notes","memory"],"mode":"keyword","per_page":2}
```

All search tools accept the following options. Omit `project_id` to search across projects. For a tag-only search, pass an empty `query`.

| Option | Meaning |
| --- | --- |
| `project_id` | Project ID |
| `tags` | Notes, memories and URLs must have all listed tags. Other collections have no tags and drop out of tagged searches. |
| `mode` | Use `semantic` for related concepts or `keyword` to skip embeddings. |
| `per_page` | Results per collection, from 1 to 100. The default is 5. |
| `page` | Start at 1. Keep the same filters and limits when requesting the next page. |

Among the search tools, only `search_knowledge` accepts `types`, `max_results` and `cursor`. Choose from `notes`, `memory`, `urls`, `emails`, `pages` and `vault_files`. Email results require email access. With all six collections enabled, the default can return up to 30 hits. A `max_results` of 3 limits the response to three hits across those collections. It can still search all six. A `types` value of `["notes"]` limits the work to one collection.

Use semantic search for decisions and concepts. Choose `types` first to reduce the number of collections searched. For example, to find a command in vault files, use `{"query":"pnpm build","types":["vault_files"],"mode":"keyword","per_page":2}` with your project ID.

Use `type:note` for an inline filter. In keyword mode, code such as `type: "draft"` or `tag: "release"` keeps the space after the colon and stays part of the query. Inline filters must agree with the tool and the selected types. Supply a query, a type or a nonblank tag. Use `*` to request all matching records explicitly.

For a capped search across several collections, look for `structuredContent.data.next_cursor`. To continue, copy it into `cursor`, omit `page` and repeat the same query, filters, mode and limits. The cursor expires five minutes after the first page. Restart at page 1 after `invalid_cursor` or `search_changed`. This can happen when indexed records change between requests. Discard the previous pages before restarting. When there is no cursor, check `has_more` and increment `page`.

Search previews show up to 400 characters per text field and up to 20 entries per metadata list. Check `metadata_truncated` for shortened fields in search previews, lists, graph entries and email thread summaries. A hit on metadata alone can omit the excerpt. A wildcard search does not imply an attachment match. URL results omit addresses longer than 2,048 characters and retain the record ID. Semantic search considers up to 1,000 candidate chunks per collection. Call the indicated `read_tool` with `read_args` when supplied. Page, vault, saved URL and attachment hits can include a character offset for the matching passage. Version 5 also supplies offsets for matches in notes, memories and email bodies. Copy the returned arguments directly into the read tool. Older indexes may omit it until the source is indexed again. For a match in attachment text, the read arguments request that text explicitly. If a search fails, retry or report the error. A failed search gives no evidence that a record is missing.

### Read part of a record

With version 5, pass `offset` or `limit` to `read_note`, `read_memory` or `read_email` for plain text. Offsets count Unicode code points. For notes and memories, read `text_content` and follow `next_offset` while `has_more` is true. For email, use `body_text.text`, `body_text.next_offset` and `body_text.has_more`. Omit both parameters to get the full record. A note window takes precedence over `include_markdown`. Read the full note before editing.

If the tool schema advertises `include_passages`, set it to `true` on `search_knowledge`, `search_notes`, `recall_memory` or `search_memory`. The tool can add `source_passage` to up to three note or memory hits. The hit's ID and project identify the source. The passage includes its revision, code-point range, clipping flags and position certainty. Use the record ID to follow up on a clipped, missing or uncertain passage before acting. Search rank and punctuation cannot establish whether a decision is current or complete. The ChatGPT app profile supports the option on its existing note and memory searches. See [Source passages](/api/search#source-passages).

### Read a matching passage

For a saved URL, call `read_url` with the `id` and `offset` returned in `read_args`. For an attachment match, call `read_email`. This example reads 800 characters starting at the offset supplied by search.

```json
{"id":"507f1f77bcf86cd799439011","include_attachment_text":true,"attachment_only":true,"attachment_offset":12200,"attachment_limit":800}
```

Read `structuredContent.data.attachment_text.text`. While `attachment_text.has_more` is true, copy `attachment_text.next_offset` into `attachment_offset` to continue. For text before the match, reduce the starting offset without going below zero. A match in the message subject may have no attachment arguments.

### Handle errors and writes

Read up to three independent records at once. Run heavy searches one at a time. If the server returns a rate limit, wait for `retry_after_seconds` before retrying. Check `isError` and read the JSON in `content[0].text` for the error code and recovery instructions.

In version 4, note and memory writes return a short receipt with the ID, project, title, edit timestamp and any warnings. Set `return_full` to `true` when you need the body back. Hosted MCP accepts JSON requests up to 2 MiB, including the tool arguments. For a larger linked Markdown file, edit the original file in the vault. Sending only the first part would replace the full file.

After a write, `search_pending: true` means the record is saved and indexing is still in progress. Keep the returned ID. Use the saved result or read by ID if you need to verify it immediately. Avoid repeating the write when search has no match yet.

When you edit a note, memory or saved URL, copy `updated_at` from the latest read into `expected_updated_at`. Use the UTC value exactly as returned, including the trailing `Z`. Timestamps can have up to three fractional digits. If the server returns `409 stale_record`, read the record again and apply your changes to that version.

Version 5 lets you pass a unique `idempotency_key` to `create_note` and `store_memory`. Reuse the key and original input after a timeout. The key belongs to one account, user and tool. A replay returns `duplicate: true`. If the input changes, the server returns `idempotency_conflict`. If the item moved, was trashed or no longer exists, check the original destination before creating another item. A `sync_warning` means the change was saved but Obsidian sync is pending.

For `delete_note`, `delete_memory`, `delete_url` and `delete_email`, pass `expected_updated_at` from a fresh record read. A mismatch returns `stale_record` and leaves the item unchanged. Search timestamps can have lower precision.

Supply up to 30 distinct tags of 1 to 200 characters each. Lists return metadata. Use a read tool for the body. List pages start at 1 and accept a limit from 1 to 100.

## Notes

### `create_note`
Create a new note in a project. When you supply HTML, Streamient derives search text from it even if you also send `text_content`. Use `text_content` for plain-text notes.

| Parameter      | Type   | Required | Description                |
| -------------- | ------ | -------- | -------------------------- |
| `title`        | string | yes      | Note title                 |
| `content`      | string | no       | Rich HTML content          |
| `text_content` | string | no       | Plain text version         |
| `tags`         | array  | no       | List of tags               |
| `project_id`   | string | no       | Project ID (default: auto) |
| `return_full` | boolean | no | Include the saved body |
| `idempotency_key` | string | no | Unique retry key of 1 to 128 printable characters |

### `read_note`
Use `include_markdown: false` to request HTML instead of Markdown for linked notes. Each response contains one body format.

Read a note by ID. For Obsidian-synced notes, a full read normally includes `markdown_content` with the original frontmatter. If you receive a `sync_warning` during a pending export, use the current note for reading. Wait for sync and read again before editing Markdown.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `include_markdown` | boolean | no (default: true) |
| `offset` | integer starting at 0 | no |
| `limit` | integer from 1 to 20,000, default 4,000 with offset | no |

### `update_note`
Update a note. For synced content, send the full `markdown_content` from `read_note` with your edits. Preserve unrelated frontmatter. Put title and tag changes in the frontmatter or update metadata separately. Combining Markdown with other editable fields returns `400 mixed_markdown_update`. HTML-only edits to synced notes return `409 markdown_required`. Use `content` (HTML) for ordinary notes. If the note already contains HTML, updating only `text_content` fails. You can still edit a plain-text note with `text_content`. Only linked notes accept `markdown_content`. Include at least one field to change.

| Parameter      | Type   | Required |
| -------------- | ------ | -------- |
| `id`           | string | yes      |
| `title`        | string | no       |
| `content`      | string | no       |
| `markdown_content` | string | no |
| `text_content` | string | no       |
| `tags`         | array  | no       |
| `expected_updated_at` | ISO timestamp | no |
| `return_full` | boolean | no |

### `delete_note`
Delete a note by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `expected_updated_at` | ISO timestamp | no |

### `list_notes`
List notes, optionally filtered by project. Start at page 1. Use a limit of 1 to 100 records.

| Parameter    | Type   | Required |
| ------------ | ------ | -------- |
| `project_id` | string | no       |
| `page`       | number | no       |
| `limit`      | number | no       |

### `search_notes`
Search notes using semantic/text search. Use only for specs, docs, ADRs, structured write-ups, or when `search_knowledge` results point to notes.
Returns lean hits with metadata and a bounded `excerpt`; use `read_note` for full content.

| Parameter  | Type   | Required |
| ---------- | ------ | -------- |
| `query`    | string | yes      |
| `per_page` | number | no       |

## Memories

### `store_memory`
Save conversation context or a lesson. Use `set_decision` when a topic needs one current choice and version history.

| Parameter    | Type   | Required | Description                   |
| ------------ | ------ | -------- | ----------------------------- |
| `title`      | string | yes      | Memory title                  |
| `content`    | string | yes      | Memory content                |
| `tags`       | array  | no       | List of tags                  |
| `source`     | string | no       | Source attribution             |
| `project_id` | string | no       | Project ID (default: auto)    |
| `return_full` | boolean | no | Include the saved body |
| `idempotency_key` | string | no | Unique retry key of 1 to 128 printable characters |

### `recall_memory`
Search memories semantically for prior decisions, debugging history, user preferences, task outcomes, or agent-scoped learnings.
Returns lean hits with metadata and a bounded `excerpt`; use `read_memory` for full content.

| Parameter  | Type   | Required |
| ---------- | ------ | -------- |
| `query`    | string | yes      |
| `per_page` | number | no       |

### `search_memory`
Alias for `recall_memory`.

| Parameter  | Type   | Required |
| ---------- | ------ | -------- |
| `query`    | string | yes      |
| `per_page` | number | no       |

### `read_memory`
Read a specific memory by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `offset` | integer starting at 0 | no |
| `limit` | integer from 1 to 20,000, default 4,000 with offset | no |

### `update_memory`
Update an existing memory.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `title`   | string | no       |
| `content` | string | no       |
| `tags`    | array  | no       |
| `expected_updated_at` | ISO timestamp | no |
| `return_full` | boolean | no |

### `delete_memory`
Delete a memory by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `expected_updated_at` | ISO timestamp | no |

### `suggest_memory_tags`
Find existing tags for reuse. Pass `project_id` to choose a project, `query` for a prefix and `limit` to bound the list. Set an integer from 1 to 100. The default is 50. Each memory counts once per tag.

### `search_knowledge`
Search the collections available to your account. Use `types` to skip unrelated collections and `max_results` to cap the combined response across them.
Returns lean hits with metadata and bounded `excerpt` fields where searchable body text exists; use the matching read tool for full content.

| Parameter    | Type   | Required |
| ------------ | ------ | -------- |
| `query`      | string | yes      |
| `project_id` | string | no       |
| `per_page`   | number | no       |
| `types` | array of `notes`, `memory`, `urls`, `pages`, `vault_files` or `emails` | no |
| `max_results` | integer from 1 to 100 | no |
| `cursor` | string from `next_cursor` | no |

### `read_vault_file`
Pass the `id` from a `vault_files` hit to read extracted text. Check `extraction_status` if the text is incomplete. This tool returns no file bytes.

### `read_page`
Pass both `parent_url_id` and `id` from a `pages` hit to read an indexed page. Keep the parent ID when requesting more text.

Both tools accept `offset` (default 0) and `limit` (default 4,000, maximum 20,000 characters). Read `text_content` and pass `next_offset` as the next `offset` while `has_more` is true. `total_chars` counts Unicode code points.

### `chat`
Use `chat` to search, analyze records or create items. Pass the returned `conversation_id` to continue a conversation. For a read-only lookup, use `search_knowledge`.

For analysis, pass `project_id` and name the record types or tags in your question. For example, ask `Summarize notes tagged onboarding`. The conversation stores the original question and the completed answer. Use a direct command such as `Create a note` to request a write.

Chat results include record IDs and short excerpts when text is available. To read a source, call its `read_tool` with the supplied `read_args`. For example, a note result with `"read_tool": "read_note"` provides the note ID in `read_args.id`. Keep any parent ID or offset in the arguments. For an attachment match, pass the supplied attachment flags and `attachment_offset` to `read_email` to read the matching passage.

To move or delete records, open **Search** in the Streamient web app. Select the records and choose **Move** or **Delete**. MCP chat cannot confirm a selection of web result cards.

The `/mcp/app` app profile hides this broad chat tool. Public app submissions expose only private notes, memories, and project metadata tools; URL, email, git sync, graph, broad search, and chat orchestration tools stay on the full `/mcp` endpoint.

| Parameter         | Type   | Required |
| ----------------- | ------ | -------- |
| `query`           | string | yes      |
| `conversation_id` | string | no       |
| `project_id`      | string | no       |

## URLs

### `save_url`
Save a URL with auto-extracted content. Set `crawl_enabled` for URL path crawling. If `duplicate` is true, Streamient returned the existing record in that project. Use `update_url` to change its title or tags. Use `read_url` for the extracted text.

| Parameter       | Type    | Required | Description                     |
| --------------- | ------- | -------- | ------------------------------- |
| `url`           | string  | yes      | URL to save                     |
| `title`         | string  | no       | Title override                  |
| `description`   | string  | no       | Description override            |
| `crawl_enabled` | boolean | no       | Enable URL path crawling        |
| `project_id`    | string  | no       | Project ID (default: auto)      |

### `list_urls`
List saved URLs, optionally filtered by project. Start at page 1. Use a limit of 1 to 100 records.

| Parameter    | Type   | Required |
| ------------ | ------ | -------- |
| `project_id` | string | no       |
| `page`       | number | no       |
| `limit`      | number | no       |

### `search_urls`
Search saved URLs using semantic/text search.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `query`   | string | yes      |

### `read_url`
Read a saved URL by ID. Version 3 returns up to 4,000 characters by default. Continue with `next_offset` while `has_more` is true.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `offset`  | number | no (default 0) |
| `limit`   | number | no (1 to 20,000) |
| `full_metadata` | boolean | no (default false) |

On v5, set `full_metadata: true` before editing tags or a long description. This returns the complete fields even when the preview shows `metadata_truncated: true`. Set `limit: 1` if you only need metadata.

### `update_url`
Update a saved URL. On v5, pass the latest `updated_at` from `read_url` as `expected_updated_at`. A successful edit returns a new `updated_at`. If `cleanup_pending` is true, the URL was saved and the indexer will retry removing crawled pages. Keep the saved result and avoid repeating the edit.

| Parameter       | Type    | Required |
| --------------- | ------- | -------- |
| `id`            | string  | yes      |
| `title`         | string  | no       |
| `description`   | string  | no       |
| `crawl_enabled` | boolean | no       |
| `tags` | string[] | no |
| `expected_updated_at` | ISO timestamp | no |

### `delete_url`
Delete a saved URL by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `expected_updated_at` | ISO timestamp | no |

## Emails

### `ingest_email`
Ingest an email into the knowledge base from raw RFC822 content or a parsed email payload. Version 5 returns a compact receipt by default. Repeating the same message in its project preserves the stored content and mailbox. A `link_warning` means the email was saved, but some thread links failed after a retry. A `search_pending` value of `true` means indexing is still pending. If `email_already_exists` appears, locate the stored message with `search_emails` or `list_emails`. If you get `email_in_trash`, restore the original message in Streamient.

| Parameter      | Type   | Required | Description                     |
| -------------- | ------ | -------- | ------------------------------- |
| `project_id`   | string | no       | Project ID (default: auto)      |
| `raw_email`    | string | no       | Raw RFC822 email content        |
| `parsed_email` | object | no       | Pre-parsed email payload        |
| `return_full` | boolean | no | Include the saved body |

### `read_email`
Read an email by ID. Body windows omit the list of message references. Use `get_email_thread` for related messages. Omit body offsets and limits for attachment-only reads. Set `include_attachment_text` to `true` to get extracted text in `attachment_text.text`. Use `attachment_text.next_offset` for the next window while `has_more` is true. Offsets count Unicode code points. The server omits attachment text by default. To read the next attachment section without repeating the message body, set both `include_attachment_text` and `attachment_only` to true.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `include_attachment_text` | boolean | no |
| `attachment_only` | boolean | no |
| `attachment_offset` | integer starting at 0 | no |
| `attachment_limit` | integer from 1 to 20,000, default 4,000 | no |
| `offset` | integer starting at 0 | no |
| `limit` | integer from 1 to 20,000, default 4,000 with offset | no |

### `list_emails`
List the latest message in each thread, optionally filtered by project. Version 5 returns `emails`, `has_more`, `next_cursor` and `next_page`. Earlier versions return an array. Version 5 also returns available email dates as `created_at` and `updated_at` in UTC.

When `has_more` is true, use `next_cursor` as `cursor` and omit `page`. On large mailboxes, the cursor resumes at the next thread so Streamient can skip earlier pages. Keep the same project and limit. If there is no cursor, use `next_page` as `page`. Cursors expire after two minutes. On large mailboxes, email changes anywhere in the account can invalidate a cursor, even if you filtered by project. For example, moving the latest message in a thread to Trash can change where the thread appears. After `invalid_email_cursor`, discard the previous pages and restart at page 1 to avoid counting a thread twice.

| Parameter    | Type   | Required |
| ------------ | ------ | -------- |
| `project_id` | string | no       |
| `page`       | number | no       |
| `limit`      | number | no       |
| `cursor` | string | no |

### `search_emails`
Search emails using semantic/text search.
Returns lean hits with metadata and a bounded `excerpt`; use `read_email` for full email content.

| Parameter  | Type   | Required |
| ---------- | ------ | -------- |
| `query`    | string | yes      |
| `per_page` | number | no       |

### `get_email_thread`
Version 3 returns a page of message summaries. Increase `page` while `has_more` is true. Use `read_email` with a message ID for its body.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `page`    | number | no (default 1) |
| `limit`   | number | no (default 20, maximum 50) |

### `delete_email`
Delete an email by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `expected_updated_at` | ISO timestamp | no |

## Projects

### `list_projects`
List all projects. No parameters.

### `get_project`
Get a project by ID.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

### `create_project`
Create a new project.

| Parameter | Type   | Required | Description              |
| --------- | ------ | -------- | ------------------------ |
| `name`    | string | yes      | Project name             |
| `color`   | string | no       | Project color (hex code) |

### `update_project`
Update a project.

| Parameter | Type   | Required | Description              |
| --------- | ------ | -------- | ------------------------ |
| `id`      | string | yes      | Project ID               |
| `name`    | string | no       | Project name             |
| `color`   | string | no       | Project color (hex code) |

### `delete_project`
Delete a project by ID (cannot delete the default project).

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

### `get_project_counts`
Get per-project document counts (notes, memories, URLs). No parameters.

## Knowledge Graph

Links connect any two items (notes, memories, URLs) in the knowledge graph. After creating an item with `create_note`, `store_memory`, or `save_url`, use `create_link` to connect it to related items. This is a two-step pattern: create the item first, then link it.

### `create_link`
Create a link between two items.

| Parameter     | Type   | Required | Values                    |
| ------------- | ------ | -------- | ------------------------- |
| `source_id`   | string | yes      |                           |
| `source_type` | enum   | yes      | notes, memory, urls       |
| `target_id`   | string | yes      |                           |
| `target_type` | enum   | yes      | notes, memory, urls       |
| `label`       | string | no       | Optional link label       |

### `get_links`
Version 4 returns one page of direct links. Increase `page` while `has_more` is true. Earlier versions return an array of all links.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `item_id` | string | yes      |
| `page` | integer starting at 1 | no |
| `limit` | integer from 1 to 100, default 50 | no |

### `get_graph`
Get nodes and edges across notes, memories and URLs. Check `metadata.partial` and `metadata.failed_sources` for unavailable or incomplete sources. Check `metadata.truncated` and the node, tag and semantic flags before drawing conclusions from missing links. Use a project filter to narrow the graph. In version 3, check `metadata.edges_truncated` before treating the returned connections as complete. Use `get_links` for one item.

| Parameter            | Type    | Required | Description                        |
| -------------------- | ------- | -------- | ---------------------------------- |
| `project_id`         | string  | no       | Filter by project                  |
| `include_tags`       | boolean | no       | Include tag-based edges            |
| `include_semantic`   | boolean | no       | Include semantic similarity edges  |
| `semantic_threshold` | number  | no       | Similarity threshold (0-1)         |
| `node_limit` | number | no | Maximum records (default and maximum 100) |
| `edge_limit` | number | no | Maximum connections (default and maximum 200) |

### `traverse_graph`
Version 4 returns one page of direct links for the starting record. Request `include_connected_ids` to also list the distinct connected IDs on this page.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `item_id` | string | yes      |
| `page` | integer starting at 1 | no |
| `limit` | integer from 1 to 100, default 50 | no |
| `include_connected_ids` | boolean, default false | no |

### `delete_link`
Delete a link between two items.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `link_id` | string | yes      |

## Git Sync

### `list_git_repos`
List git repos configured for a project.

| Parameter    | Type   | Required | Description                |
| ------------ | ------ | -------- | -------------------------- |
| `project_id` | string | no       | Project ID (default: auto) |

### `add_git_repo`
Add a git repository to sync with a project. Imports markdown files as notes/memories. Defaults to read-only — it never writes back to the repo unless `sync_mode` is `read_write`.

| Parameter       | Type   | Required | Description                                        |
| --------------- | ------ | -------- | -------------------------------------------------- |
| `repo_url`      | string | yes      | HTTPS git repo URL                                 |
| `name`          | string | no       | Friendly label for this repo                       |
| `branch`        | string | no       | Branch to sync (default: main)                     |
| `sync_mode`     | string | no       | `read_only` (default) imports only; `read_write` also exports notes/memories back to git |
| `auth_token`    | string | no       | Personal access token for private repos            |
| `notes_path`    | string | no       | Directory in repo mapped to notes (default: notes) |
| `memories_path` | string | no       | Directory in repo mapped to memories               |
| `sync_path`     | string | no       | Subfolder within repo to sync (default: /)         |
| `sync_interval` | number | no       | Whole minutes, minimum 5 (default 10)             |
| `commit_sync_enabled` | boolean | no | Import git commits as memories (default: true)     |
| `commit_history_days` | number | no | Whole days to backfill, minimum 1 (default 90)   |
| `project_id`    | string | no       | Project ID (default: auto)                         |

### `update_git_repo`
Wait until `git_sync_status` shows that the current sync has finished. Keep the repository URL, branch and sync folder unchanged once records are linked. For a different source, use `add_git_repo`. Set `sync_interval` to at least 5 whole minutes and `commit_history_days` to at least 1 whole day.

| Parameter        | Type    | Required |
| ---------------- | ------- | -------- |
| `id`             | string  | yes      |
| `name`           | string  | no       |
| `repo_url`       | string  | no       |
| `branch`         | string  | no       |
| `auth_token`     | string  | no       |
| `enabled`        | boolean | no       |
| `sync_mode`      | string  | no       |
| `notes_path`     | string  | no       |
| `memories_path`  | string  | no       |
| `sync_path`      | string  | no       |
| `sync_interval`  | number  | no       |
| `trash_on_delete` | boolean | no       |
| `commit_sync_enabled` | boolean | no |
| `commit_history_days` | number | no |

### `remove_git_repo`
Remove a git repo configuration and its local working copy.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

### `trigger_git_sync`
Start a background sync. A pull can overwrite imported records or move them to Trash. In `read_write` mode, Streamient can also push commits to Git. The response confirms the start. Pass the returned `repo_id` as `id` to `git_sync_status` before reporting the outcome.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

### `git_sync_status`
Check `status` for `in_progress`, `success` or `failed`. Review `summary` for conflicts, even after a successful run. If the run failed, check `error` before retrying.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

## Versioned decisions

Use these tools on the full MCP endpoint when a topic has one authoritative choice.

Omit `project_id` to use the default project. Start with `expected_version: 0`, then pass the version returned by a fresh read. On conflict, read the key again and verify the intended change. Revocation clears the current choice. A new choice requires its own explicit write.

`recall_memory`, `search_memory` and `search_knowledge` return current decisions as memory hits. Follow a hit with `read_memory`. The restricted ChatGPT profile supports active decision recall through its existing memory tools. The explicit decision tools require the full profile.

See the [Decisions REST reference](/api/memories#versioned-decisions) for a replacement and revocation example.

### `set_decision`

Declare or replace a choice. Pass `key`, `expected_version`, `title`, `content` and optional `tags`.

### `read_decision`

Pass `key` to read the current choice and version.

### `revoke_decision`

Pass `key` and `expected_version` to revoke the current choice.

### `read_decision_history`

Pass `key` to read superseded and revoked choices. Follow `next_offset` using `offset`. Optionally set `limit` from 1 to 100.

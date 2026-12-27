---
title: Streamient Knowledge Search API
description: "Search Streamient notes, memories, URLs, email, pages and vault files. Filter by project, limit MCP results and continue a search with a cursor."
---

# Search API

## Combined Knowledge Search

Use `POST /api/v1/search/knowledge` for a combined search. Replace the sample project ID with your own. Omit `project_id` to search the whole account.

```json
{
  "query": "search term",
  "project_id": "0123456789abcdef01234567",
  "tags": ["typerelay"],
  "types": ["notes", "memory"],
  "page": 1,
  "per_page": 10
}
```

For this filtered request, a search with no matches returns the following response.

```json
{
  "results": {
    "notes": { "found": 0, "page": 1, "hits": [] },
    "memory": { "found": 0, "page": 1, "hits": [] }
  },
  "total": 0,
  "page": 1,
  "pages": 1
}
```

This endpoint searches notes, memories, URLs, emails, crawled pages, and vault files. Queries without tags, types, or a page number retain semantic search. Filtered and paginated text searches use text matching; filter-only searches of notes, memories, URLs, and emails read stored records, including records awaiting indexing. Memory search also returns current [versioned decisions](/api/memories#versioned-decisions) from MongoDB by literal terms and tags.

Decisions are read-only in web search. Use the decision endpoints to change a choice. Mobile search omits decision records. AI Chat uses the current choice for decision follow-ups within the authorized search scope.

- `project_id` limits results to one project. Omit it to search all projects in the current account.
- `tags` requires exact membership of every requested tag. A record tagged `typerelay`, `api`, and `debugging` matches `tags: ["typerelay"]`. Text mentions and similar tag names do not match.
- `types` matches any listed type. Use `type:note,memory,url,email` in either search input, or send an array such as `types: ["notes", "memory"]`. Singular aliases normalize to `notes`, `memory`, `urls`, and `emails`; existing `pages` and `vault_files` filters remain supported. Inline and array values merge and deduplicate. Empty or unknown values inside a type filter return HTTP 400; an omitted or empty array leaves types unrestricted.
- Types combine with project and tag filters: `type:note,memory tag:typerelay` returns only notes or memories carrying that exact tag. Email access restrictions still apply.
- Tags apply to notes, memories, and URLs. Emails retain labels; pages and vault files retain their existing fields.
- Set `query` to `""` for tag-only searches, or use `tag:typerelay` and `tag:"public api"` syntax.
- `per_page` counts records **per collection**. With `page`, tags, or types, the response includes `total`, `page`, and `pages`. Iterate through `pages` for every match.

## Compact search for MCP clients

To request compact results through REST, send `options.mcp` to `POST /api/v1/search/knowledge`. When calling the MCP tool `search_knowledge` directly, omit `options`. The tool sets up compact retrieval.

```json
{
  "query": "getIndexedPage",
  "project_id": "0123456789abcdef01234567",
  "mode": "keyword",
  "types": ["notes", "memory"],
  "per_page": 2,
  "max_results": 3,
  "options": { "mcp": true }
}
```

This request searches two collections and returns up to three hits in total. A decision change invalidates an outstanding capped-search cursor. Restart the search from the first page after a search change. `keyword` skips embeddings. Use `semantic` for related concepts. Compact searches use the index for ordinary records, including for tag-only queries. If a write returns `search_pending: true`, read the saved record by ID until it appears in search.

- Use a nonempty `types` array or omit it. An inline type can narrow the selection. A conflicting inline type returns HTTP 400.
- Check `results` and each collection's `has_more`. When the response includes `next_cursor`, send it as `cursor` in the next request and omit `page`. Keep the same account, user, filters, query, mode and limits.
- Without a cursor, increment `page` if any collection has more results. Discard earlier pages and restart at page 1 on `invalid_cursor` or HTTP 409 `search_changed`. Cursors expire five minutes after the first page.

For an exact match on a title or other metadata, the result may omit an excerpt. Use the record ID to check the source. A wildcard match alone does not select an attachment. For small capped keyword or project searches, the server can fetch extra candidates in the first request to avoid a second request when few collections match. Specify `types` to narrow that work.

For a version 5 MCP search hit, `read_args.offset` is a location hint in a note, memory or email body. It can point to the start of an indexed chunk. Offsets count Unicode code points. To read from the beginning, request a plain text window with `GET /api/v1/notes/{id}?mcp=true&offset=0&limit=800`. The same query works on `/memories/{id}` and `/emails/{id}`. Use `next_offset` from the note or memory, or `body_text.next_offset` from the email. Use the record's full-precision update timestamp for guarded writes.

### Source passages

Set the top-level field `"include_passages": true` in a compact search to verify source text for up to three returned notes and memories. This works on `POST /api/v1/search/mcp` and on `/api/v1/search/knowledge`, `/api/v1/notes/search` and `/api/v1/memories/search` with `options.mcp: true`. Results keep their existing order, pagination and preview fields.

The response adds `document.source_passage` to each attempted hit. Use `source_id` and `project_id` from the surrounding document for provenance. `field` identifies the stored plain-text field and `revision` is the update timestamp of the verified record. `text` contains up to 480 Unicode code points. `offset` is inclusive and `end_offset` is exclusive, both relative to the source of length `total_chars`. With a usable hint, the window can start up to 180 code points before it, with space for text on both sides. Near the end it can shift earlier. With no hint it starts at zero.

`position` is `literal` when the query was verified at the hinted location, `approximate` when the hint could not be confirmed, or `missing` when there was no hint. `clipped_left` and `clipped_right` indicate which sides still have source text. Read by ID to check context and reconcile competing decisions. A sentence ending inside a passage says nothing about whether the decision is complete.

A null passage means the server could not verify or safely return the window. This includes missing publication claims, stale hits and notes stored only as legacy HTML. The field is absent on older servers and on hits outside the passage budget. Follow with a read by ID when the record could affect the answer. The ordinary search views, quick search and AI Chat use separate search paths and require explicit adoption to use these passages.

See [MCP search and follow-up reads](/mcp/tools#search-and-follow-up-reads) for the tool response format.

## Selectable Results and Bulk Actions

The search modal's **View all results** opens the same results page used by AI search. Select individual records, Shift-click checkboxes to select or deselect a range on the current page, or use the single **Select all** checkbox for every matching record, including other pages. The standard floating action bar appears only while records are selected; its close button clears the selection. Selection persists across pages. Applying new filters clears the selection once results arrive. If a page request or **Select all** fails, the previous selection stays in place. When a record leaves the results, Search removes it from the selection.

The results form includes a **Types** multi-select alongside Search, Project, and Tags. Typed filters populate the pickers after searching; clearing all types restores unrestricted search. Filters survive pagination and page refresh. Successful bulk actions refresh sidebar counts even without a socket connection; delayed responses cannot overwrite newer counts. Count-fetch errors retain existing values and show an error notification.

- `POST /api/v1/search/results`: filters, paginated records, counts, and server-rendered row fragments. Set `compact` to `true` to receive `items` and `html` without a second copy of the records grouped under `results`.
- `GET /api/v1/search/tags?project_id=...`: available tags for the project.
- `POST /api/v1/search/selection`: resolve every matching page into fixed signed record references.
- `POST /api/v1/search/actions`: apply `move`, `add_tags`, `remove_tags`, or `trash` to at most 50 selected references per request.
- `POST /api/v1/search/item`: reconcile one result after an update without replacing the surrounding list.

Use the exact item references returned by results or selection. Send `filters`, `items`, and `action`; moves also require the destination `project_id`, while tag actions require `tags`. Each item contains `id`, `type`, `version`, and `ticket`.

Tickets bind the account, record version, and filters, including normalized types. Changing the type scope invalidates old selection tickets. Records changed since selection fail individually and remain selected for review; successful records update immediately. Unsupported actions also fail individually. Trash is reversible; this API never permanently deletes records.

## Type-Specific Search

For searching within a single type:

| Type     | Endpoint                          |
| -------- | --------------------------------- |
| Notes    | `POST /api/v1/notes/search` |
| Memories | `POST /api/v1/memories/search`    |
| URLs     | `POST /api/v1/urls/search`        |
| Emails   | `POST /api/v1/emails/search`      |

## AI Chat

```
POST /api/v1/chat
```

```json
{
    "query": "What did I save about Redis caching?",
    "conversation_id": "optional-for-context",
    "project_id": "optional-project-filter"
}
```

Search requests return structured `search_filters` for the shared results page. For example, “show me all the records with the tag Typerelay” becomes an exact tag filter scoped to the selected project. The active app project initializes the AI project picker; changing it clears prior search context. Analysis and conversational answers use the configured AI provider.

For streaming replies, use `POST /api/v1/chat/stream`. Read each `token` event and wait for `done` before treating the answer as complete. An `error` event or a disconnected stream leaves the answer incomplete. Closing the connection cancels the active provider request.

The deprecated `POST /api/v1/chat/search` endpoint accepts `"stream": true`. Each data event carries a JSON object with a `text` field. Only a completed reply ends with `[DONE]`. A failure after the stream starts sends an `error` event instead.

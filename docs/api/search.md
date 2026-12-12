---
title: Streamient Knowledge Search API
description: "Search notes, memories, URLs, emails, and crawled pages through Streamient's combined knowledge, semantic, and type-specific REST API endpoints."
---

# Search API

## Combined Knowledge Search

The recommended search endpoint searches across **all data types** in a single request.

```
POST /api/v1/search/knowledge
```

```json
{
    "query": "search term",
    "project_id": "optional-project-id",
    "tags": ["typerelay"],
    "types": ["notes", "memory"],
    "page": 1,
    "per_page": 10
}
```

**Response:**

```json
{
    "success": true,
    "results": {
        "notes": { "found": 5, "page": 1, "hits": [] },
        "memory": { "found": 3, "page": 1, "hits": [] }
    },
    "total": 8,
    "page": 1
}
```

This endpoint searches notes, memories, URLs, emails, crawled pages, and vault files. Queries without tags, types, or a page number retain semantic search. Filtered and paginated text searches use text matching; filter-only searches of notes, memories, URLs, and emails read stored records, including records awaiting indexing.

- `project_id` limits results to one project. Omit it to search all projects in the current account.
- `tags` requires exact membership of every requested tag. A record tagged `typerelay`, `api`, and `debugging` matches `tags: ["typerelay"]`. Text mentions and similar tag names do not match.
- `types` matches any listed type. Use `type:note,memory,url,email` in either search input, or send an array such as `types: ["notes", "memory"]`. Singular aliases normalize to `notes`, `memory`, `urls`, and `emails`; existing `pages` and `vault_files` filters remain supported. Inline and array values merge and deduplicate. Empty or unknown values inside a type filter return HTTP 400; an omitted or empty array leaves types unrestricted.
- Types combine with project and tag filters: `type:note,memory tag:typerelay` returns only notes or memories carrying that exact tag. Email access restrictions still apply.
- Tags apply to notes, memories, and URLs. Emails retain labels; pages and vault files retain their existing fields.
- Set `query` to `""` for tag-only searches, or use `tag:typerelay` and `tag:"public api"` syntax.
- `per_page` counts records **per collection**. With `page`, tags, or types, the response includes `total`, `page`, and `pages`. Iterate through `pages` for every match.

## Selectable Results and Bulk Actions

The search modal's **View all results** opens the same results page used by AI search. Select individual records, Shift-click checkboxes to select or deselect a range on the current page, or use the single **Select all** checkbox for every matching record, including other pages. The standard floating action bar appears only while records are selected; its close button clears the selection. Selection persists across pagination and clears when applying different filters.

The results form includes a **Types** multi-select alongside Search, Project, and Tags. Typed filters populate the pickers after searching; clearing all types restores unrestricted search. Filters survive pagination and page refresh. Successful bulk actions refresh sidebar counts even without a socket connection; delayed responses cannot overwrite newer counts. Count-fetch errors retain existing values and show an error notification.

- `POST /api/v1/search/results`: filters, paginated records, counts, and server-rendered row fragments.
- `GET /api/v1/search/tags?project_id=...`: available tags for the project.
- `POST /api/v1/search/selection`: resolve every matching page into fixed signed record references.
- `POST /api/v1/search/actions`: apply `move`, `add_tags`, `remove_tags`, or `trash` to at most 50 selected references per request.
- `POST /api/v1/search/item`: reconcile one result after an update without replacing the surrounding list.

Use the exact item references returned by results or selection. Send `filters`, `items`, and `action`; moves also require the destination `project_id`, while tag actions require `tags`. Each item contains `id`, `type`, `version`, and `ticket`.

Tickets bind the account, record version, and filters, including normalized types. Changing the type scope invalidates old selection tickets. Records changed since selection fail individually and remain selected for review; successful records update immediately. Unsupported actions also fail individually. Trash is reversible; this API never permanently deletes records.

MCP and CLI searches accept `project_id`, `mode`, `page` and `per_page`. Use `tags` for notes, memories and URLs. An empty query with tags finds records that match every tag. With `search_knowledge` you can restrict `types` and set a combined `max_results`. For REST requests with `options.mcp` set to `true`, a capped search across collections can return `next_cursor` alongside `results`. Copy it to `cursor` and omit `page` to continue. Keep the user, project, query, filters, mode and limits unchanged. Choose the needed collections before setting a result cap. Discard previous pages and restart on HTTP 409 `search_changed`. Restart from page 1 if the cursor expires after five minutes or the server rejects it because the index changed. See the [search and follow-up reads guide](/mcp/tools#search-and-follow-up-reads).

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

Search requests return structured `search_filters` for the shared results page. For example, “show me all the records with the tag Typerelay” becomes an exact tag filter scoped to the selected project. The active app project initializes the AI project picker; changing it clears prior search context. Analysis and conversational answers continue using the configured AI provider.

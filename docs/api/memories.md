---
title: Streamient Memory API
description: "Create, list, search, update, and delete short-form memories with Streamient's REST API, including pagination, tags, and project-scoped examples."
---

# Memories API

Memories are short-form context entries scoped to the authenticated user.

## List Memories

```
GET /api/v1/memories?page=1&per_page=20&document_tags=tag1
```

## Create Memory

```
POST /api/v1/memories
```

```json
{
    "title": "Architecture Decision",
    "content": "We chose Redis for caching because...",
    "document_tags": ["architecture", "decisions"],
    "related_file_ids": ["optional-file-id"]
}
```

## Get Memory

```
GET /api/v1/memories/:id
```

## Update Memory

```
PUT /api/v1/memories/:id
```

```json
{
    "title": "Updated Title",
    "content": "Updated content",
    "document_tags": ["updated-tag"]
}
```

## Delete Memory

```
DELETE /api/v1/memories/:id
```

## Search Memories

```
POST /api/v1/memories/search
```

```json
{
    "query": "search term",
    "document_tags": ["optional-filter"],
    "page": 1,
    "per_page": 10
}
```

Uses semantic/BM25 search. Returns results sorted by text match then recency.

## Tag Suggestions

```
GET /api/v1/memories/tags/suggest?q=prefix&project=project-id&limit=50
```

Returns bounded tag autocomplete suggestions based on existing memory tags. Default limit is 50, max is 100.

## Versioned decisions

Use a decision when an AI client should retrieve one current choice for a named topic. Choose a stable lowercase key such as `release-day`. Each team and project has its own keys. A missing `project_id` selects the team's default project for decision operations.

| Method | Path under `/api/v1` | Purpose |
| --- | --- | --- |
| PUT | `/decisions/{key}` | Declare a new choice or replace the current choice |
| GET | `/decisions/{key}` | Read the current choice and version |
| POST | `/decisions/{key}/revoke` | Revoke the current choice |
| GET | `/decisions/{key}/history` | Read choices that were superseded or revoked, with actor and time |

Add `?project_id={id}` to any of these paths to select a project. Use an authenticated team credential. Full MCP OAuth credentials need `mcp:read` to read decisions and `mcp:write` as well to change them.

For the first choice, call `PUT /decisions/release-day` with:

```json
{
    "expected_version": 0,
    "title": "Release day",
    "content": "Ship on Friday.",
    "tags": ["release"]
}
```

The response has a `decision` object with `id`, `key`, `project_id`, `version`, `state` and `current`. Submit `expected_version: 1` and the full Tuesday choice to replace Friday. To revoke Tuesday, post `{"expected_version": 2}` to the revoke endpoint. The version advances to 3 and `current` becomes null. A later choice must use version 3. Every stale or duplicate transition gets HTTP 409 with code `decision_conflict`. Read the key again before deciding whether to retry.

Ordinary memory and knowledge searches include current decisions as memory hits. Open a hit using its `decision-…` ID at `GET /memories/{id}`. A revoked hit returns 404. Use the decision endpoints to change a choice. The history endpoint returns newest entries first. Pass its `next_offset` as `offset` to continue. The default page size is 20 and `limit` accepts up to 100.

Decision search matches literal terms and tags in MongoDB, including when ordinary memories use semantic search. Matching decisions come before indexed memories in that collection. Legacy notes and memories retain their existing content and behavior. If an older choice was separately saved in a note or memory, review that record when adopting a decision. Structured search filters support decisions. Raw Typesense filter and ranking options apply to indexed memories.

Decisions stay out of Typesense and become searchable after the MongoDB write commits. Roll out the API and full MCP server together. Ensure MongoDB has the unique `host_id, project, key` index on `decisions` before opening writes. Existing records need no backfill or reindex. A project with decision history cannot be deleted through ordinary project deletion. The per-key history is subject to MongoDB's document size limit.

AI follow-up turns for teams using decisions build their context from current sources. Existing chat transcripts and client-side copies remain available to their readers.

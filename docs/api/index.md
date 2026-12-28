---
title: Streamient REST API Reference
description: "Use the Streamient REST API to manage projects, notes, memories, URLs, emails, search, and knowledge graphs across Cloud and self-hosted deployments."
---

# API Reference

Streamient exposes a REST API at `/api/v1/` for managing notes, memories, URLs, projects, and search.

## Base URL

:::tabs
== Cloud
```
https://app.streamient.com/api/v1
```
== Self-Hosted
```
https://your-instance.com/api/v1
```
:::

## Authentication

All API endpoints require authentication via one of:

- **Bearer Token** (JWT) — `Authorization: Bearer <token>`
- **Access Token** — `Authorization: Token <access_token>`

See [Authentication](./authentication) for details.

## Endpoints Overview

| Resource    | Endpoints                                    |
| ----------- | -------------------------------------------- |
| Projects    | `GET /projects`, `GET /projects/:id`         |
| [Project activity](/guide/activity) | `GET /projects/:id/activity` on Pro and Team |
| Notes       | `GET POST /notes`, `GET PUT DELETE /notes/:id` |
| Memories    | `GET POST /memories`, `GET PUT DELETE /memories/:id` |
| URLs        | `GET POST /urls`, `GET PUT DELETE /urls/:id` |
| Emails      | `GET /emails`, `POST /emails`, `POST /emails/search`, `GET /emails/:id/thread` |
| Search      | `POST /search/knowledge`                     |
| Graph Links | `GET POST /graph-links`, `DELETE /graph-links/:id` |

## Move, copy or delete a batch

Use `POST /batch/move`, `POST /batch/copy` or `POST /batch/delete`. Set `type` to `notes`, `memories`, `urls` or `emails`. For moves and copies, set `project` to the destination project ID.

**Selected items.** Send the IDs in `ids`. For a move or deletion, include the edit timestamp you reviewed for each ID in `expected_updated_at`. For example, a request to move one note looks like this.

```json
{
    "type": "notes",
    "project": "65c0f911b987443a70000001",
    "ids": ["65c0f911b987443a70000002"],
    "expected_updated_at": {
        "65c0f911b987443a70000002": "2026-12-01T10:15:30.123Z"
    }
}
```

**All matching items.** Call `GET /batch/count?type=notes&project=<source-project-id>` and review the count. Send `all: true` with the returned `count`, `selected_at` and `selection_token`. Use the same `type` and put the source project ID in `filterProject`. Omit `ids`. If you counted across all projects, omit `filterProject` too.

For more than 1,000 items, send up to 1,000 IDs in `visible_ids` to limit response details. Use `[]` for counts only. Check `failed_count` even after HTTP 200. Review changed items before retrying them. If you receive HTTP 409, request a new count and review the selection again.

## Interactive Reference

The full OpenAPI specification is available as an interactive reference in the sidebar under **OpenAPI Reference**.

You can also access the raw spec at `/api-docs` on your running instance:

:::tabs
== Cloud
```
https://app.streamient.com/api-docs
```
== Self-Hosted
```
https://your-instance.com/api-docs
```
:::

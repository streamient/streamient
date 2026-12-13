---
title: Streamient URL API
description: "Save, extract, list, search, update, recrawl, and delete bookmarked URLs through the Streamient API, with project-scoped request examples."
---

# URLs API

Save and manage bookmarked URLs with automatic content extraction.

## List URLs

```
GET /api/v1/urls?project_id=<id>&page=1&per_page=20
```

## Save URL

```
POST /api/v1/urls
```

```json
{
    "url": "https://example.com/article",
    "title": "Optional title override",
    "description": "Optional description",
    "crawl_enabled": false,
    "project_id": "optional-project-id"
}
```

When saved, Streamient auto-extracts the page title, description, Open Graph image, and text content using Cheerio.

If the account already has the same active URL saved, Streamient returns the existing URL with `duplicate: true` and does not create another record.

Set `crawl_enabled: true` to enable URL path crawling for static and server-rendered HTML with Crawlee. Crawled pages are re-indexed every 24 hours.

## Get URL

```
GET /api/v1/urls/:id
```

The response includes `text_content`, the plain text parsed from the saved page, and `is_indexed`, which reports whether the URL document was indexed successfully.

To read a section, request `GET /api/v1/urls/:id?mcp=true&offset=0&limit=4000`. The offset counts Unicode code points. Set a limit from 1 to 20,000. Use `next_offset` while `has_more` is true. Add `full_metadata=true` to read the complete title, description and tags with that section. With `mcp=true`, save and update requests return compact metadata.

## Update URL

```
PUT /api/v1/urls/:id
```

```json
{
    "title": "Updated Title",
    "description": "Updated description",
    "crawl_enabled": true
}
```

To prevent a stale edit, copy the URL’s `updatedAt` value into `expected_updated_at` in the request body. If the server returns `409 stale_record`, read the URL again and check the changes before retrying.

Set `crawl_enabled: false` to stop URL path crawling and remove crawled pages for this URL from the pages index.

## Resync Crawled Pages

```
POST /api/v1/urls/:id/resync
```

Starts a background crawl. Existing pages stay searchable while Streamient fetches and indexes their replacements. The response reports `deleted_pages: 0`.

## List Crawled Pages

```
GET /api/v1/urls/:id/pages?page=1&limit=100
```

Returns one entry per indexed crawled URL. Counts and pagination exclude additional text chunks created for long pages.

## Get Crawled Page Indexed Text

```
GET /api/v1/urls/:id/pages/:pageId
```

Returns the selected crawled page and its full `text_content`, reconstructed in order from the indexed chunks. `index_complete` is `false` if one or more expected chunks are missing.

## Delete URL

```
DELETE /api/v1/urls/:id
```

## Search URLs

```
POST /api/v1/urls/search
```

```json
{
    "query": "search term"
}
```

---
title: Save and Search URLs with Streamient
description: "Save webpages in Streamient with automatic title, description, image, and content extraction, then organize, search, edit, crawl, and connect each URL."
---

# URLs

Save links to articles, documentation, tools, or any webpage. Streamient automatically extracts the page content so you can search your bookmarks by what they say — not just their address.

## What You Can Do

### Save a URL

Open **URLs** in your project, click **Add URL**, and paste a link. Streamient fetches the page and extracts:

- **Title** and **description** from meta tags
- **Open Graph image** for a visual preview
- **Full text content** for search indexing

You can override the extracted title or description with your own if you prefer.

If the project already contains the address, open the existing URL to edit its details or add links. Saving the same address again leaves the existing title, description and links in place.

Editing the title or description keeps the current crawl settings and indexed pages.

To change the address, save a new URL. Each address keeps its own extracted text, screenshot and crawled pages. The API returns `409 url_address_change` if you try to replace an existing address.

### Search

URLs are searchable across four fields: title, description, full text content, and vector embedding. This gives URLs the broadest search surface of all item types — you can find a saved link by anything that appeared on the page.

### Scheduled Crawling

Enable **crawl** on any URL to have Streamient periodically re-fetch and re-index the page content. This keeps your saved links up to date as web pages change over time. Crawling runs automatically on a daily schedule.

For pages you want to index more deeply, URL path crawling follows links under the saved URL path only.

### Project Assignment

Every URL belongs to a project. Filter by project in the sidebar to work with a focused set of bookmarks.

### Links

Connect a URL to related notes, memories, or other URLs. Open a URL, scroll to the **Links** section, and search for items to connect. Links appear as removable badges and show up in the [Knowledge Graph](/guide/graph).

### Batch Operations

Select multiple URLs with checkboxes to move them between projects or trash them in bulk.

### Browser Extension

In **Saved URLs**, click **Browser extension** next to **Add URL** to open the [extension guide](/guide/browser-extension/) in a new tab. You can save the page you’re reading or turn on [automatic capture](/guide/browser-extension/url-capture#automatic-capture) to save pages based on how long you spend on them.

## How It Works

When you save a URL, the content extractor (Cheerio-based) fetches the page and pulls out structured data. The extracted content is stored in MongoDB and indexed in Typesense with a vector embedding. If extraction fails (e.g., the page blocks requests), the URL is still saved with whatever metadata you provided.

Crawl-enabled URLs are processed by Crawlee's CheerioCrawler, which fetches the HTML returned by the server and follows links under the saved URL path. It does not execute client-side JavaScript, so JavaScript-only content and links are not indexed.

Moving a saved URL to trash removes its crawled pages from search and stops scheduled crawling. Permanently deleting it also removes its stored crawl state.

Choose **Resync now** to start a new crawl. If a page fails to load or indexing fails, you can still search its last indexed content.

Overlapping crawls publish one at a time for each saved URL. A failed publication removes only its own search chunks. Cleanup failures are retained and retried by the scheduled crawler. Restoring a URL and crawling it again keeps the new pages safe from an older trash operation.

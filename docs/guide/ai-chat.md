---
title: Streamient AI Chat Guide
description: "Use Streamient AI Chat to search, analyze, summarize, compare, and manage shared knowledge with natural-language questions and cited source results."
---

# AI Chat

Streamient includes a built-in AI chat that lets you search, analyze, and manage your team's memory layer using natural language.

## What You Can Do

### Search Your Knowledge

Ask questions in plain English. The AI searches across all your notes, memories, URLs, and crawled pages using semantic vector search.

> "What did I save about Docker networking?"

> "Find notes related to project planning"

To match tags exactly, ask `Show me the notes with tag qa` or `List records with tags "New York" and travel`. Put quotes around tags with spaces. The word `notes` in `List records with tag "notes"` is a tag. You can also use `type:notes tag:qa`.

An exact search uses the selected project even when you ask it during another conversation. Open a match in the results panel to read the record.

### Get Stats

Ask about your data and the AI returns counts of active records. Trashed records and search-index chunks do not increase these totals. The breakdown includes vault files. Select a project for its counts or choose "All" for account totals.

> "How many notes do I have?"

> "Show me my usage stats"

### Create Items via Chat

Create notes, store memories, or save URLs directly from the chat. If the selected project is no longer active, chat asks you to choose a project before it saves anything.

> "Remember that the deploy key expires on June 15"

> "Save this URL: https://example.com/article"

> "Create a note about today's meeting decisions"

### Analyze & Summarize

Request summaries, comparisons, or deeper analysis across your stored knowledge. The AI retrieves relevant context and generates an answer.

> "Summarize everything I have about our API design"

> "Compare my notes on React vs Vue"

### Manage Items

Move items between projects or delete them. Destructive actions (like delete) require confirmation before executing.

To move the results on screen, use a direct command and the exact name of one project.

> "Move these results to the Work project"

If the name matches more than one project or none at all, chat asks for clarification. If only some records move, the remaining failed records stay available for retry.

> "Delete the memory about the old server"

## How It Works

Streamient handles exact filters directly. For other messages, a model identifies whether you want to search, check counts, take an action, analyze records or continue a conversation. Streamient retrieves records and uses the chat model for analysis.

## Using the Chat

The chat sidebar is available on every page. To start:

1. Type your question or command in the input field
2. Press Enter or click Send
3. Results appear as cards in the main content area
4. Click any result to open it in a modal for viewing or editing

### Project Filter

Use the project dropdown above the chat input to scope searches to a specific project. Leave it on "All" to search everything.

### Conversation History

Open history to see your recent conversations. Each title comes from the first question. Select a conversation to resume it, or start a new chat to clear the current thread.

Web and mobile show the latest 200 messages in reading order. Select **Load older messages** to see the previous page. If history fails to load, try again. If a reply stops early, treat the text as incomplete.

## Configuration

Exact tag and type filters work without an AI key. For questions that need a model, see [Configuration](/selfhosted/configuration) for provider and model settings.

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

An exact search uses the selected project, even during a conversation. To move matches, select the records on the Search page and choose **Move**. You can review records across several pages before you move them.

### Get Stats

Ask about your data and the AI returns counts of active records. Trashed records and search-index chunks do not increase these totals. The breakdown includes vault files. Select a project for its counts or choose "All" for account totals.

> "How many notes do I have?"

> "Show me my usage stats"

### Create Items via Chat

Start with a direct command such as `Create a note`, `Remember that` or `Save this URL`. A question about a record or a link alone does not ask chat to save it. Chat saves new items in the selected project. If you name a different project in the command, select it first and try again. If the selected project is no longer active, chat asks you to choose a project before it saves anything.

> "Remember that the deploy key expires on June 15"

> "Save this URL: https://example.com/article"

> "Create a note about today's meeting decisions"

### Analyze & Summarize

Ask for a summary or comparison. Specify the project, record types or tags to narrow the sources. Notes, memories and URLs support tags. Analysis uses one matching passage per source so a long document leaves room for other records. Email results can include text from a matching attachment. Open **History** to read the original question and completed answer.

> "Summarize everything I have about our API design"

> "Compare my notes on React vs Vue"

### Manage Items

Use **Search** to review records across several pages. Select the records and choose **Move** or **Delete**. Confirming **Delete** moves supported records to **Trash**, where you can restore them.

To move records through chat, ask for a preview. For example, type `Move notes about onboarding to project Work`. Check the cards, then use the exact name of the destination.

> "Move these results to the Work project"

If the name matches more than one project or none at all, chat asks for clarification. Chat skips records that changed after the preview. Review those records again in Search before retrying. A search limited to Work cannot bring records from other projects into Work.

A new preview replaces the previous selection, even if it finds no matches. The move command applies only to the records shown. If a card came from an analysis or conversation, chat can refresh the records first. Review the new preview before repeating the move command. If no records remain, check **Search**.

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

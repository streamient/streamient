---
title: Streamient MCP Server
description: "Connect AI assistants to Streamient through MCP so they can securely search, create, update, and link shared notes, memories, URLs, emails, and projects."
---

# Streamient MCP Server

Connect your AI tools to Streamient with the Model Context Protocol (MCP) — an open standard that lets AI assistants work directly with your notes, memories, saved URLs, emails, projects, and knowledge graph.

Instead of copying context between tools, your assistant reads and writes the same shared memory layer your team already trusts — across sessions, projects, and clients.

For coding tasks, start with a [scoped keyword search](./tools#search-and-follow-up-reads) for a function or command. Use semantic search to find earlier decisions. [Check the connected tools](./setup#check-the-connected-tools) before using new options in Codex or Claude.

## What is MCP?

MCP is an open standard, developed by Anthropic, that creates a universal bridge between AI assistants and external tools. With the Streamient MCP server, your assistant can search and update your knowledge base directly — securely, and with your permission — without you leaving the chat.

## What you can do with it

With Streamient MCP, your AI assistant can:

- **Search across everything** — find relevant notes, memories, URLs, emails, and pages with one knowledge search
- **Remember decisions and learnings** — store memories so context persists across sessions
- **Create and update notes** — keep specs, docs, and meeting notes in one place
- **Save and read URLs** — bookmark pages with extracted content for later retrieval
- **Search and read emails** — retrieve email records, inspect threads, and keep email context available to AI clients
- **Connect related knowledge** — link items into a graph and traverse connections
- **Organize by project** — work within the right project automatically
- **Ask in natural language** — use AI chat to search, create, and analyze

The full server profile with email and Git sync enabled exposes **50 tools** across notes, memories, decisions, URLs, emails, projects, graph, Git sync, and search. Supported connections also expose checkpoint tools and, on Pro and Team, [project activity](./tools#project-activity).

The [Streamient CLI](/cli/) exposes the same live catalog to shells, scripts, CI jobs, and coding agents without duplicating the REST implementation.

Public app submissions can use the curated `/mcp/app` endpoint on the same server. It exposes only private notes, memories, and project metadata tools; URL, email, git sync, graph, broad search, and chat orchestration tools remain available only on the full `/mcp` endpoint.

App-only authorization stays restricted when a client changes endpoints. Each OAuth connection is bound to the account and permissions approved during sign-in; reconnect when changing that account or authorization.

## Request validation

Record and project IDs must contain exactly 24 lowercase hexadecimal characters. MCP rejects malformed IDs before calling the API.

HTTP and SSE requests forward the resolved client IP to the API. Both services use the same proxy trust policy: forwarding headers are accepted only from private-network peers. Keep these listeners behind trusted proxies that replace client-supplied IP headers. Rejected credentials count toward a per-IP limit, including attempts that change tokens. Stdio does not forward a client IP. An SSE connection must reconnect if its client IP changes.

## How it works

1. **Connect once** — add the Streamient MCP server to your AI client.
2. **Authenticate** — sign in with OAuth (recommended) or a personal access token.
3. **Ask in natural language** — tell your assistant what you need ("save this decision", "what did we decide about auth?").
4. **Streamient runs the tool** — the request executes securely against your account, respecting your permissions.
5. **Get results back** — your assistant returns the answer and keeps the context for next time.

## Supported AI clients

Streamient MCP works with any MCP-compatible client, including:

- Claude Desktop & Claude.ai
- Claude Code
- Cursor
- VS Code (with Copilot)
- ChatGPT
- Windsurf
- Codex CLI

## Next steps

- **[Setup & Authentication](./setup)** — connect your client with OAuth or a token
- **[Tools](./tools)** — the full reference, including optional tools
- **[Streamient CLI](/cli/)** — shell, script, CI, and coding-agent access
- **[Codex Desktop](./codex-desktop)** — local plugin for scoped retrieval and approved saves
- **[Claude Code](./claude-code)** — connect MCP and check a saved decision across sessions
- **[Cursor (IDE)](./cursor-ide)** — global User Rules and project rules
- **[Agent configuration](./agents)** — the `AGENTS.md` / `CLAUDE.md` template

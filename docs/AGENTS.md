# Streamient Docs Instructions

## Worktree and branch safety

- Never stage or commit worktree directories or Git worktree metadata into a repository. Keep worktree directories inside a repository ignored, and inspect staged paths before committing. Intended source changes made within a worktree may still be committed normally.
- Never push a branch whose name starts with `codex/` or `claude/` to any remote unless the user explicitly instructs you to push that branch. Permission to create a worktree, implement a task, or commit locally does not authorize pushing these branches. This restriction applies to all agents and takes precedence over general push instructions.

- When reporting information, be extremely concise and sacrifice grammar for the sake of concision.

# Context

Streamient is not a note taking or second brain app. Refer to it as a "memory layer for AI-native teams" or "a place that turns scattered company knowledge into AI-ready context every assistant can use". Avoid calling it a "personal knowledge library" or "second brain".

## Documentation
- For **Cursor** + Streamient MCP (global User Rules, project rules): maintain [MCP → Cursor (IDE)](/mcp/cursor-ide) from `docs/mcp/cursor-ide.md`.
- Follow the repository's Streamient MCP bootstrap and current server usage guidance for retrieval and persistence; do not maintain a separate workflow here.
- DO NOT store documentation files in the root of the project.
- Notes and memory should be tagged with "streamient-docs" for easy retrieval by agents.

## Project Overview
- VitePress 1.6.4 static docs site, deployed at `streamient.com/docs/`
- Config: `.vitepress/config.js`, theme: `.vitepress/theme/index.js`
- OpenAPI spec auto-generated via `scripts/export-openapi.js` from the root `swagger.js`
- Uses `vitepress-openapi` for interactive API reference and `vitepress-plugin-tabs` for Cloud/Self-Hosted content toggling

## Dual-Edition Structure
- **Cloud** (`app.streamient.com`): pages under `cloud/` — account, billing, support
- **Self-Hosted**: pages under `selfhosted/` — installation, configuration, upgrading
- **Shared pages** (API, MCP): use `:::tabs` blocks for URL/config differences between editions
- Tab choice persists in localStorage across pages — readers pick once
- Features are identical across editions; only hosting/setup/URLs differ

### Tab Syntax
```md
:::tabs
== Cloud
Cloud-specific content here
== Self-Hosted
Self-hosted content here
:::
```

## File Structure
```
docs/
├── index.md                 # Home page (layout: home)
├── getting-started.md       # Edition chooser with tabs
├── cloud/                   # Cloud-only pages
│   ├── index.md
│   ├── account.md
│   ├── billing.md
│   └── support.md
├── selfhosted/              # Self-hosted-only pages
│   ├── index.md
│   ├── installation.md
│   ├── configuration.md
│   └── upgrading.md
├── api/                     # Shared API docs (tabbed URLs)
│   ├── index.md
│   ├── authentication.md
│   ├── notes.md
│   ├── memories.md
│   ├── urls.md
│   ├── search.md
│   └── operations/          # Auto-generated OpenAPI pages
├── mcp/                     # Shared MCP docs (tabbed config)
│   ├── index.md
│   ├── setup.md
│   └── tools.md
└── .vitepress/
    ├── config.js            # VitePress config, sidebar, nav
    ├── theme/index.js       # Theme setup + plugin registration
    └── data/openapi.json    # Generated OpenAPI spec
```

## Conventions
- Cloud domain: `app.streamient.com`
- Self-hosted placeholder: `your-instance.com`
- When adding new pages, update sidebar config in `.vitepress/config.js`
- Edition-specific content goes in `cloud/` or `selfhosted/`; shared content uses `:::tabs` blocks
- Do not duplicate shared content across edition sections — use tabs instead

## Commands
- `pnpm dev` — Dev server at `localhost:5173` (hot reload)
- `pnpm build` — Export OpenAPI spec + build static site
- `pnpm preview` — Preview built site at `localhost:4173`

## IMPORTANT: Code Formatting
- tab size: 4
- Indent code
- Never compress or "minify" code

## Existing functionality
- For authorized implementation work, reuse existing components and interactions rather than building alternatives unless explicitly requested.
- Acceptance tests and independent reviews must compare behavior with the original workflow, not just the new implementation. Exercise affected actions and report differences or untested paths.

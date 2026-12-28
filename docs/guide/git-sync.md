---
title: Streamient Git Sync Guide
description: "Synchronize Markdown notes, memories, and commit history between Streamient and Git repositories with configurable read-only or bidirectional sync."
---

# Git Sync

Streamient can synchronize markdown files and read commit messages from Git repositories, keeping your notes, memories, and project history in sync with a version-controlled repo. By default a repo is **read-only** — content flows from the repo into Streamient and nothing is ever written back. Switch a repo to **read/write** to also push notes and memories back to the repo as commits.

::: info Availability
Git Sync is available with **Pro**, **Team**, an active **Pro or Team trial**, or a **self-hosted** installation.
:::

## How It Works

1. Add one or more Git repos to a project
2. Streamient clones the repo and scans for `.md` files
3. Files in the **notes directory** become Notes; files in the **memories directory** become Memories
4. A scheduler re-syncs every 10 minutes (configurable per repo)
5. In **read/write** mode, items edited in Streamient are converted back to Markdown and pushed as commits (read-only repos skip this entirely)
6. Git commits are imported as searchable Memories by default

### Sync Modes

Each repo has a **sync mode**:

- **Read-only** (default) — Streamient only *imports* from the repo. It never commits or pushes, so adding a repo can never modify it. This is the safe default.
- **Read/write** imports the repository first, then exports notes and memories as commits. If a new filename is taken, Streamient picks a free name such as `name-2.md`. Plain-text notes keep their text. A leading dot in a generated filename becomes an underscore.

Streamient imports tracked Markdown files from the branch you selected. It keeps leading indentation, including a code block on the first line. If Git cannot fetch or switch to that branch, the sync stops. Files left over from an interrupted export stay out of the next import.

Choose visible directories for sync. Hidden directories are excluded. If Git ignores a new export, check the conflict summary and update the ignore rule before syncing again.

You can change the mode any time from the repo's settings or via the API/MCP `sync_mode` field. Existing repos created before sync modes were introduced keep read/write behavior.

### Changing a connected repository

Wait for an active sync to finish before you change settings or disconnect the repository. If Streamient returns HTTP 409, check the sync status before retrying.

Once the repository has linked records, keep its URL, branch and sync folder unchanged. Create a separate connection for a different source. Otherwise a missing path could look like a deleted file.

### Conflict Resolution

If a Markdown file has invalid metadata at the top of the file (frontmatter), Git Sync lists the file as a conflict and continues with the other files. Correct the metadata in Git and sync again. Streamient keeps the linked record and skips exports to the affected path until the conflict is resolved.

Git Sync uses guarded conflict handling. If the same item changed in both Streamient and Git since the last sync, Streamient skips the overwrite and records a conflict in the sync summary.

If a Git edit or deletion affects a record linked to Obsidian, Streamient keeps the vault copy and reports a conflict. Check the differences before applying the change in Obsidian.

Streamient checks the exact version it exported. An edit saved during a push stays pending for the next sync, even if you made it within the same second. An edit during an import can cause a conflict. Changing a linked file from a note to a memory or vice versa also raises a conflict. Keep the original type to continue syncing that file.

When you edit only the title or tags, Streamient keeps the original Markdown body, including tables, and preserves other frontmatter fields. Use YAML for frontmatter. Streamient rejects JavaScript headers. If converting HTML to Markdown would lose formatting or updating a YAML field could remove a comment, sync reports a conflict. Check the conflict summary before editing the file in Git or simplifying the note in Streamient.

If a push stops before Streamient saves the result, run sync again. Streamient checks the intended path and content before creating another file.

New imports use dates from Git history. If a commit is dated in the future, Streamient uses the import time for the record and keeps the original date in Git metadata. A later import that changes the content advances the Streamient edit timestamp even if the Git commit has an earlier date. For guarded edits, use the latest `updated_at` returned by the read tool.

### Deleted Files

When a previously synced Markdown file is deleted from Git, Streamient moves the linked Note or Memory to trash by default. If the Streamient item has newer local edits, the item is kept and a conflict is recorded.

If the file returns while its linked record is still in Trash, Streamient reports a conflict. Restore the record in Streamient and check its contents before syncing again. Moving a record to Trash removes its manual knowledge links.

### Commit Memories

Git Sync can import commit history as Memories. New repo connections import commits from the last 90 days by default, then follow the commit history from the last synced commit. This includes new commits with older dates. If a history rewrite removes the last synced commit, Streamient checks the configured history window again.

Each commit Memory includes:

- Full commit message
- Author and committer details
- Authored and committed dates
- Branch and repository
- Changed files with Git status codes

## Directory Mapping

By default, the sync expects this structure in your repo:

```
repo-root/
├── notes/
│   ├── meeting-notes.md
│   └── ideas/
│       └── project-alpha.md
└── memories/
    ├── api-patterns.md
    └── debugging-tips.md
```

You can customize the directory names when adding a repo (e.g., `docs` instead of `notes`).

## Frontmatter

Each `.md` file can include YAML frontmatter to control how it's imported:

```markdown
---
title: My Note Title
tags:
  - project-alpha
  - meeting
type: note
---

The actual content starts here…
```

| Field   | Description                                                                 |
|---------|-----------------------------------------------------------------------------|
| `title` | Item title. Falls back to filename if omitted.                             |
| `tags`  | Array of tags applied to the item.                                         |
| `type`  | `note` or `memory`. Overrides directory-based detection.                   |

## Repository Access

Streamient Cloud accepts public HTTP(S) repository URLs. Local filesystem paths, SSH transports, and private network destinations are blocked. Private repository contents remain supported through an access token when the repository server has a public address. Self-hosted installations keep their configured Git transport support.

Scheduled sync renews its lock while it runs. After a server restart, an interrupted sync can run again once its previous lock expires.

## Adding a Git Repo

### Via the UI

1. Open a project from the sidebar
2. Scroll to the **Git Sync** section
3. Click **Add Repo**
4. Enter the repo URL, branch, and optional access token
5. Choose the **sync mode** — Read-only (default) or Read/write
6. Adjust the notes/memories directory paths if needed

### Via the API

```bash
curl -X POST https://app.streamient.com/api/v1/projects/{project_id}/git-repos \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repo_url": "https://github.com/user/my-notes.git",
    "branch": "main",
    "sync_mode": "read_only",
    "auth_token": "ghp_xxxx",
    "notes_path": "notes",
    "memories_path": "memories"
  }'
```

### Via MCP

Use the `add_git_repo` tool:

```
repo_url: https://github.com/user/my-notes.git
branch: main
sync_mode: read_only
auth_token: ghp_xxxx
```

## Configuration Options

| Option          | Default    | Description                                              |
|-----------------|------------|----------------------------------------------------------|
| `repo_url`      | —          | HTTPS URL of the Git repository (required)               |
| `branch`        | `main`     | Branch to sync                                           |
| `sync_mode`     | `read_only`| `read_only` imports only; `read_write` also exports back to git |
| `auth_token`    | —          | Personal access token for private repos (encrypted)      |
| `sync_interval` | `10`       | Minutes between automatic syncs (minimum 5)              |
| `notes_path`    | `notes`    | Directory in repo mapped to Notes                        |
| `memories_path` | `memories` | Directory in repo mapped to Memories                     |
| `sync_path`     | `/`        | Subfolder within the repo to sync (for monorepos)        |
| `trash_on_delete`| `true`    | Move items to trash when their `.md` file is deleted     |
| `commit_sync_enabled`| `true` | Import Git commits as searchable Memories                |
| `commit_history_days`| `90`   | Whole days to backfill on first sync (minimum 1)         |
| `enabled`       | `true`     | Enable/disable automatic sync                            |

## Manual Sync

Trigger a sync at any time:

- **UI**: Click the sync button (↻) next to a repo
- **API**: `POST /api/v1/git-repos/{id}/sync`
- **MCP** starts a background sync with `trigger_git_sync`. Pass the returned `repo_id` as `id` to `git_sync_status` to check progress. Review the summary for conflicts after the run finishes.

## Environment Variables

| Variable            | Description                                          |
|---------------------|------------------------------------------------------|
| `GIT_ENCRYPTION_KEY`| 32-byte key (or 64-char hex) for encrypting PAT tokens at rest. **Required** for Git Sync. |

Generate a key:

```bash
openssl rand -hex 32
```

## Security

- Access tokens are encrypted at rest using AES-256-GCM
- Tokens are never returned in API responses (masked as `••••••••`)
- Git operations use HTTPS only
- Repos are cloned into an isolated directory per tenant

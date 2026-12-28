---
title: Streamient Obsidian Sync Guide
description: Synchronize notes, memories, saved URLs, Markdown, Canvas, Bases, documents, and attachments between an Obsidian vault and Streamient.
---

# Obsidian Sync

Streamient Sync is a first-party Obsidian plugin for scoped two-way synchronization between one vault and multiple Streamient projects. It runs inside Obsidian, connects to hosted or self-hosted Streamient, works on desktop and mobile, and supports multiple devices on each connection.

::: info Availability
Obsidian Sync is available with **Pro**, **Team**, an active **Pro or Team trial**, or a **self-hosted** installation. The server must enable `OBSIDIAN_SYNC_ENABLED`.

[Streamient Sync is available in the Obsidian Community directory](https://community.obsidian.md/plugins/streamient-sync) for Obsidian 1.13.0 and newer.
:::

## What Syncs

- Markdown files become Streamient Notes by default.
- Markdown with `streamient_type: memory` becomes Streamient Memory.
- Saved URLs synchronize as Markdown under each project's `URLs` folder. URL, title, tags, and description round-trip; extracted and crawled page text stays server-managed.
- Canvas and Bases content is mirrored and indexed.
- Supported PDFs, Word documents, and text files are mirrored and text-indexed.
- Images, audio, video, and other attachments are mirrored and metadata-indexed.
- Each project defaults to `Streamient/<Project name>`; its project folder always synchronizes both ways.
- Extra vault content is Off by default. Per project, it can include selected folders/files or the unassigned remainder of the vault.
- A local path belongs to only one project. Managed project folders and explicit selections are excluded from another project's entire-vault scope.

The plugin excludes `.obsidian`, `.git`, `.trash`, other dot-folders, operating-system metadata, and temporary files.

A synchronized saved URL uses this format:

```markdown
---
title: Obsidian
streamient_type: url
url: https://obsidian.md/
tags:
  - reference
---
The free and flexible app for your private thoughts.
```

Edit the frontmatter to change the title or tags. Save a different address as a new URL so the extracted text stays with its source. Edit the body to change the saved description. Streamient's extracted page text and optional crawl results are not copied into the file and cannot be overwritten from Obsidian.

Keep the `.md` extension when you rename a linked note, memory or URL. To convert it to another file type, create a separate file. Use YAML for metadata. Streamient rejects executable JavaScript headers.

Edits keep the original record owner. Moving a project folder refreshes searchable paths. Moving a linked record to Trash removes its manual knowledge links.

## Install the Plugin

Install the stable plugin from Obsidian Community Plugins:

1. Open **Settings → Community plugins** in Obsidian.
2. Select **Browse** and search for **Streamient Sync**.
3. Select **Install**, then **Enable**.

You can also open the [Streamient Sync Community listing](https://community.obsidian.md/plugins/streamient-sync) directly.

To test prerelease builds, install [BRAT](https://obsidian.md/plugins?id=obsidian42-brat), add `https://github.com/streamient/streamient-obsidian`, and enable **Streamient Sync**. For manual installation, download `main.js`, `manifest.json`, and `styles.css` from the [latest GitHub release](https://github.com/streamient/streamient-obsidian/releases) and place them in `<vault>/.obsidian/plugins/streamient-sync/`.

## Connect a Vault

1. Open **Settings → Streamient Sync**.
2. Enter the hosted or self-hosted Streamient URL.
3. Select **Sign in** and approve `vault:read` and `vault:write` access. This becomes the default account.
4. Add any active projects from that account. Use **Add account** to authorize another work or personal user; each OAuth refresh token remains separate in Obsidian SecretStorage.
5. Configure optional extra vault content for each project.
6. Review upload/download/trash counts and transfer bytes, then explicitly start the first sync.

Each device authorizes separately. OAuth refresh credentials use Obsidian SecretStorage and are never stored in the vault plugin configuration.

Large scoped manifests are uploaded in ordered batches of 500 entries. The preview pass is non-mutating and returns a compact summary; Streamient creates export files only after confirmation. Server-side Note, Memory, and URL exports are then materialized in resumable batches of 25 so large projects stay below proxy timeouts. Projects run sequentially so one large profile cannot start competing scans or uploads.

Changing **Project folder** moves existing synchronized files and history in resumable batches instead of disconnecting the old paths. Each file move and its change record commit together. Repeated moves between the same folders produce distinct revisions. The plugin removes source folders only when they are empty, preserves unrelated content, and requires a fresh review after the move.

Each user can have up to four active vault uploads per account. This limit is separate from mobile document imports.

If Streamient confirms a save with a pending sync warning, keep the saved record. The next vault export retries the change, including moves to trash. If you empty Trash first, Streamient keeps the pending deletion and retries it against the original linked file. New vault files also preserve the body of plain-text notes.

During a pending export, MCP `read_note` returns the current note with a `sync_warning`. Wait for the export to finish, then read the note again to get the original Markdown and frontmatter before editing.

If a linked Markdown edit cannot reach its vault connection, the API reports a conflict. Keep your changes and retry after reconnecting the vault.

Moving a Note, Memory, or saved URL to another Streamient project keeps the same record and content. Its old linked Markdown file becomes a protected trash entry. If the destination has an enabled Obsidian connection, the record is exported into that project's managed folder; otherwise it remains in the destination without a vault link and can be exported when a connection is enabled later. Existing files are preserved when names collide.

For moves between connected projects, Streamient keeps the original Markdown available until the destination file is saved. If the move needs a retry, the next export can reuse the original formatting and custom frontmatter.

Late edits or restores from the old file cannot move the record back or overwrite its new copy. Uploaded offline edits are retained as recoverable conflict revisions. To move the record back, use Streamient's project move action rather than restoring the old vault file. Exporting current Streamient content to Markdown does not reimport it or reset the record's project, tags, or modification time.

## Abort and Resume

Select **Abort** on the active project to stop after the current request or upload chunk. An incomplete upload session is canceled and removed. Already completed changes remain synchronized; no rollback is attempted. The project stays paused until **Resume** is selected.

Removing selected content or a project profile stops further synchronization while retaining both local and Streamient copies. Re-adding it performs normal newest-wins reconciliation.

## Conflict Handling

Every file has a server revision. When both sides changed from the same older revision, the newest normalized modification time wins. Device times more than five minutes away from server time use the server receipt time; exact ties keep the current server version. The losing version remains recoverable for 30 days.

When you edit a linked record in Streamient, keep its type in the Markdown frontmatter. Changing a note to a memory or a memory to a note through a record edit causes a conflict. Metadata edits preserve YAML comments and custom fields. New exports keep HTML tables and their cell boundaries.

Each accepted content edit advances the Streamient record version, even when two edits share a file timestamp. For MCP edits, use the latest `updated_at` from Streamient as `expected_updated_at`. The file's modification time belongs to Obsidian.

If you lose a sync response, retry with the same operation ID. Streamient returns the original outcome, including whether it accepted an edit that conflicted with another version. If a rename fails, both files keep their original paths.

Project settings shows the conflict history. API responses include the losing revision identifier and authenticated download URL while that recovery snapshot is retained.

Duplicate operations, repeated file hashes, and changes relayed through Obsidian Sync are idempotent. Concurrent retries of an upload chunk keep one accepted copy, and cleanup preserves active uploads. Staged chunks remain available until upload completion is saved. If saving fails, retry completion without uploading the chunks again. Cleanup failures do not fail a completed upload; retrying completion also retries cleanup. Renaming onto an unrelated existing path creates a conflict-suffixed file instead of destroying either file.

When a title starts with a dot or tilde, Streamient adds an underscore to the exported filename. For example, `.draft` becomes `_.draft.md`. This keeps the file visible to sync.

## Storage and search

Uploads share one storage limit across devices. If two uploads would exceed it, the one that no longer fits fails. Free space before retrying. Trashed files count toward vault storage until retention removes their content links.

Text extraction runs in the background. Streamient resumes interrupted jobs automatically and checks the file revision before it saves extracted text.

## Trash and Disconnect

Deletes move the file and projected Streamient item to trash. Restoring on either side restores the other side. After the 30-day retention period, trashed files lose their content links and expired revision history is removed. A lightweight tombstone prevents stale offline devices from silently resurrecting old data. During retention, restored files keep their content. After the content expires, upload a copy to restore the file.

Encrypted blobs are currently retained to protect content that another file or upload may still reference. Deleted content can therefore continue to use server disk space; automatic removal of unreferenced blobs is deferred until reference creation and cleanup can be coordinated safely.

Signing out stops every profile on that device while retaining profile configuration and existing Streamient knowledge. Each profile can reconnect its own OAuth account later.

Project settings also offers **Remove connection**. This removes the vault mirror records, attachment links, revisions, and sync history while retaining projected Streamient Notes, Memories, and saved URLs as normal project content. Encrypted bytes follow the retention policy above so removing one connection cannot erase another connection’s shared content.

## Privacy

Vault content is sent over TLS in server-readable form because Streamient must read it for indexing, previews, extraction, and editing. Synchronized file chunks are encrypted at rest with AES-256-GCM. The Obsidian plugin contains no advertising, analytics, or telemetry.

## Server Configuration

| Variable | Description | Default |
|---|---|---|
| `OBSIDIAN_SYNC_ENABLED` | Enables the API and project settings UI | `false` |
| `OBSIDIAN_VAULTS_DIR` | Shared persistent encrypted blob directory | `assets/obsidian-vaults` |
| `OBSIDIAN_VAULT_ENCRYPTION_KEY` | Required 32-byte or 64-character hexadecimal AES key | — |
| `OBSIDIAN_SYNC_MAX_FILE_BYTES` | Maximum synchronized file size | `200000000` |
| `OBSIDIAN_SYNC_MAX_VAULT_BYTES` | Maximum stored bytes per connection | `10000000000` |
| `API_RATE_LIMIT_OBSIDIAN_PER_MINUTE` | Credential-scoped request ceiling for large vault synchronization | `3000` |

The web and scheduler replicas must see the same `OBSIDIAN_VAULTS_DIR`. Generate a key with `openssl rand -hex 32` and keep it in deployment secrets.

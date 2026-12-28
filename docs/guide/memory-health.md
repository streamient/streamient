---
title: Streamient Memory Health Guide
description: "Find and review possible duplicate or conflicting project knowledge with Streamient Memory Health."
---

# Memory Health

Memory Health helps teams review possible duplicates and conflicts in a project's notes, memories, and approved decisions. Findings are suggestions: a person decides what to do. A scan does not change the source records.

Memory Health is available on Pro and Team. Free workspaces, including Free trials, see a locked upgrade view. Paid team members can view issues; workspace owners and admins can scan, confirm reviews, and reverse resolutions. See [billing](/cloud/billing) for plan details.

## Scan a project

1. Open **Memory Health** at the bottom of the project's sidebar, below Emails.
2. Select **Scan project**. Wait at least one minute before scanning the same project again.
3. Select **Open** or **Resolved**, then filter by **All types**, **Conflicts**, or **Duplicates**. Counts show open and resolved issues for the project.
4. Open an issue to compare its evidence, source details, and suggested effect. Check the source records before acting.

Scans are bounded, not a complete audit. A manual scan starts with up to 10 recent notes, 10 recent memories, and 30 current decisions, then selects candidates within a 250-source budget. It skips unsuitable evidence, including records over 16,000 characters. Indexing changed notes and memories and changing decisions also trigger incremental checks. Run a scan to review the project; a clear result does not prove all knowledge is consistent.

For some ambiguous, closely matched pairs in a manual scan, Streamient may use AI classification when an AI provider is available and the workspace has quota. AI classification is optional and skipped if unavailable or unsuccessful. It does not approve changes. See [daily AI limits](/cloud/billing#daily-ai-limits).

## Review an issue

Owners and admins choose an action, enter a reason, and select **Confirm**. If the evidence changed during review, open the latest version first.

- **Review merge** selects a primary record and merged text for future search. Both originals remain available and the review is recorded. **Keep separate** leaves both searchable as written.
- For conflicts, **Keep current decision** or **Keep first record** keeps the first item current; **Mark as proposal** identifies the other as a proposal. **Set separate scopes** distinguishes where each applies. **Replace approved decision** creates a new decision version with the supplied text; the previous version stays in decision history.
- **Dismiss** closes an issue without changing its records or search results.

The issue's **Review history** records the action and reason. To undo a resolution, open it under **Resolved**, select **Reverse resolution**, enter a reason, and confirm. The issue reopens and the review remains in history. Reversing a decision replacement restores the previous decision as a new version; it does not erase decision history.

### Example: duplicate retrieval

Suppose two notes both say “Deploy on Tuesday.” Before review, a search can return both notes. An admin reviews the duplicate, chooses the first as primary, confirms the merged text, and gives a reason. Future search uses that text under the primary record instead of returning the merged peer as a separate result. The original notes remain available. Reversing the resolution restores their previous search behavior.

## Setup and rollback

The feature is additive; existing records need no backfill. Start with a project scan after enabling a paid plan. Preserve the original records and review history when moving or restoring data. If you need to roll back a review, use **Reverse resolution**, including for decision replacements; disabling or removing the feature alone does not undo a replacement. Clearing health metadata for merged records requires reindexing those records so the merge search filter is removed. Preserve the history during rollback.

Memory Health uses existing search and review workflows; it adds no MCP tools.

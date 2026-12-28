---
title: Streamient Memory Health Guide
description: "Find duplicate notes and conflicting memories in a Streamient project, compare sources, and review or reverse a change."
---

# Memory Health

Two notes give different release dates. A new proposal lists a lower price than the approved decision. Memory Health puts the records side by side so you can check what changed and decide which answer to use.

Memory Health is available on [Pro and Team](/cloud/billing). Members can view issues. Owners and admins can scan a project, confirm a change, or reverse a review. Workspaces on Free see an upgrade prompt, including during a trial.

## Automatic checks

Streamient checks each active project in the background when Memory Health first becomes available on Pro or Team. You can keep working while projects run in small batches. Open **Memory Health** to see the last scan time and any issues.

Moving from Free to a paid plan starts a new check of each project, even if you were on a paid plan before. Switching between Pro and Team keeps the existing results. Your review history and dismissals stay in place.

After the first scan, Streamient checks new and edited notes and memories during indexing. It checks decisions when they change. Automatic checks use no daily AI workflows. Only a person can approve a change.

## Scan a project manually

1. Open **Memory Health** at the bottom of the project in the sidebar, below **Activity**.
2. To run another check, select **Scan project**. You can scan the same project once a minute.
3. Choose **Open** or **Resolved**. Filter by **Conflicts** or **Duplicates** to narrow the list.
4. Open an issue. Check the excerpts, dates, and sources. An approved decision also shows its version.

Each scan starts with up to 10 recent notes, 10 recent memories, and 30 current decisions. Streamient looks for related records and checks up to 250 sources in all. It skips records longer than 16,000 characters. An empty list means these checks found no open issues.

A manual scan may use AI to compare up to four ambiguous pairs when workspace settings and [daily limits](/cloud/billing#daily-ai-limits) allow it. Scans leave the original records and approved decisions unchanged.

## Resolve an issue

Choose an action and review its effect on future answers. Enter a reason and select **Confirm**. If the evidence changed, review the latest version first.

### Duplicates

**Review merge** lets you choose a primary record and edit the text that search will return. For example, before a merge, searching for “deploy” might return two notes that say “Deploy on Tuesday.” After you confirm, search returns the merged text under the primary record. You can still open both originals and check their sources.

Choose **Keep separate** to leave both records searchable as written.

### Conflicts

If a decision sets a price of $49 and a newer note proposes $45, the approved price stays at $49. Choose the action that fits the evidence.

- **Keep current decision** keeps the approved answer. For two ordinary records, **Keep first record** identifies which one to use.
- **Mark as proposal** labels the second record as a proposal.
- **Set separate scopes** gives each answer a context, such as staging or production.
- **Replace approved decision** lets you review and approve new wording. This creates a new decision version. Earlier versions stay in the history.

For either type of issue, **Dismiss** closes the issue without changing search results. The same pair stays dismissed until its evidence changes materially.

## Reverse a review

Open **Resolved** and expand **Review history** to see who acted, when, why, and which versions they reviewed. Select **Reverse resolution**, enter a reason, and confirm. The issue reopens and the review stays in the history. Reversing a decision replacement restores the earlier wording as a new version.

## Setup and rollback

Keep the indexing worker running. It checks projects that have not had a scan yet, then retries failed scans in order, starting with the oldest failure. If a project deletion stops midway, the worker can scan the active project once the deletion request expires. No manual data migration is required.

Before rolling back the software, reverse any changes you want to undo. Keep the original records, decision versions, and review history. Reindex affected notes and memories if you remove merge metadata. Rolling back the software alone leaves approved decision versions in place.

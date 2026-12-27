---
title: Streamient Plugin for Codex Desktop
description: "Install Streamient in Codex Desktop, enable automatic project recall, resume tasks from checkpoints, and use scoped searches and approved saves."
---

# Streamient Plugin for Codex Desktop

Use the Streamient Cloud plugin in local Codex desktop threads on macOS or Linux. It can bring in short excerpts from an opted-in project before Codex answers. Use the bundled skill to save a note or decision when you authorize the content and destination.

## Install from a personal marketplace

1. Install Node.js 24 or later. Make sure `node` is on the desktop app's hook command path.
2. Copy the reviewed [plugin directory](https://github.com/streamient/streamient/tree/develop/apps/codex-plugin) from a Streamient checkout to `~/.codex/plugins/streamient-local`. Keep the copy outside any working repository and include its hidden files. The package uses the Codex compatibility manifest so the bundled MCP mapping can declare scopes and allowed tools.
3. Add this entry to your personal marketplace at `~/.agents/plugins/marketplace.json`. If you already have a marketplace, add the entry to its `plugins` array and keep its existing name.
4. Restart the desktop app. Open the Plugins Directory, select **Local Streamient**, and install **Streamient**. Review both hooks separately in **Settings → Hooks** before trusting them. Recheck trust after updates.

```json
{
  "name": "local-streamient",
  "interface": { "displayName": "Local Streamient" },
  "plugins": [
    {
      "name": "streamient",
      "source": { "source": "local", "path": "./.codex/plugins/streamient-local" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_USE" },
      "category": "Productivity"
    }
  ]
}
```

See the [OpenAI plugin packaging guide](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually) and [Codex hook trust documentation](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks). This package uses manual local installation. For self-hosted Streamient, use the [manual MCP connection](./setup#http-transport).

To upgrade an existing local installation to 0.1.3, replace the marketplace source copy with the reviewed plugin directory, including its hidden files. Restart Codex, reinstall the plugin from **Local Streamient**, and review both hooks again in **Settings → Hooks**. Your recall configuration and grant live in `~/.config/streamient-codex`.

## Opt in to automatic reads

Run `node ~/.codex/plugins/streamient-local/login.mjs`. Open the displayed consent link, check the active Streamient account and the **Read knowledge** permission, then approve. The local callback closes after sign-in. The hook uses this separate OAuth grant because the connected MCP hook template cannot filter a prompt before transmitting its arguments. The grant has `mcp:read` access to the approved account. The hook itself calls only scoped note and memory search and bounded reads. Codex manages its own MCP connection for manual searches and writes.

Create `~/.config/streamient-codex/config.json` with mode `600` inside the private directory created by sign-in. Keep it outside Git, including dotfiles repositories. Use the canonical absolute Git root of the checkout as the key under `repositories`. Set `retrieval` to `true`, replace the sample IDs with the Streamient project IDs you want to use, and set `defaultProject` to one of the aliases you listed.

```json
{
  "repositories": {
    "/absolute/path/to/checkout": {
      "retrieval": true,
      "topicMode": "derived",
      "defaultProject": "atlas",
      "projects": {
        "atlas": { "id": "aaaaaaaaaaaaaaaaaaaaaaaa" },
        "beacon": { "id": "bbbbbbbbbbbbbbbbbbbbbbbb" }
      }
    }
  }
}
```

Choose the recall mode for each checkout.

- **Derived keywords.** Set `"topicMode": "derived"` to opt in. The hook handles short questions such as “How does search work?”, “Can you explain search?”, and “How does automatic recall work?” It extracts up to three keywords locally from a built-in vocabulary. It skips questions with unfamiliar words, possible names, or sensitive markers. This mode requires no topic list.
- **Configured topics.** Omit `topicMode` or set it to `"configured"` to keep automatic recall restricted to exact topic phrases. Add a `topics` array to each project, for example `"topics": ["release cadence", "build cache"]`. Use only one to three lowercase words per phrase that you are willing to send to Streamient. Existing configurations keep this mode.

In derived mode, 0.1.2 also handles simple instructions such as “Check the deployment workflow,” “Review the migration plan,” “Update the pricing page,” and “Check the navigation.” Use `check`, `review`, or `update` with a single subject. The subject must use up to three approved lowercase keywords or match the exact phrase `migration plan`, `pricing page`, or `navigation`. Ask for a manual MCP search for lists, extra clauses, or unfamiliar subjects.

Ask “What did we decide about release cadence?” in a new thread to use the default project. Ask “In beacon, what did we decide about release cadence?” to switch to Beacon. Ordinary turns keep the selected project. A turn without an eligible subject clears the topic hint. Short follow-ups such as “What did we decide?”, “Why?”, or “Proceed” can reuse a recent topic. If a project switch is unclear, name a configured alias explicitly before resuming recall.

“What changed in the Codex plugin?” uses `codex plugin` as its derived query. When the selected project alias is `streamient`, “What changed recently in the Streamient Codex plugin?” uses the same query in that project.

### Shared checkouts

For a shared Ghost checkout, set `"retrieval": true`, `"topicMode": "derived"`, and `"shared": true`. Omit `defaultProject` and list each allowed product alias and project ID under `projects`. Start each new task with one configured alias. For example, use “Helpmonks: update the pricing page” or “For Razuna, review the navigation.” A short continuation such as “Proceed” can reuse the current project and topic. An unnamed, mixed, or unsupported task clears both hints. For those requests, ask Codex to use the existing Streamient MCP connection and name the project.

The hook sends the configured phrase or derived keywords and project ID to a scoped keyword search. With passage support, Streamient verifies the indexed source and can return bounded [source passages](/api/search#source-passages) in that search response. The hook checks the project ID and source revision and excludes records updated more than 180 days ago.

Derived keywords rank verified passages by distinct term coverage, with ties in their original order. The hook quotes the top passage if its whole text can be safely represented within the message budget. A clipped or oversized top passage yields a read-by-ID reference. Other relevant records get references if space remains. Codex should read the sources before acting and use them to reconcile past and current decisions. Search order does not establish which decision supersedes another.

When the server supports bounded reads but returns no passage fields, the hook verifies each candidate with a separate read of up to 400 code points. Each read starts 80 code points before the reported match offset, or at the start of the record if the offset is missing or smaller than 80. The hook checks the record ID, project ID, and revision and can include excerpts of up to 105 UTF-8 bytes each. Derived keywords rank those excerpts by distinct term coverage, with ties in their original order.

Automatic recall caps the entire message at 600 UTF-8 bytes and runs within a 900 ms process budget. The Codex hook timeout is one second. Recall can omit records when the server cannot verify the indexed revision, the search misses the source, or the request runs out of time. Use manual Streamient search to look further.

Use “No memory” or “Can you answer with memory turned off?” to skip automatic retrieval and clear recall hints. Use this control for sensitive turns and attachments. Codex can omit attachments from the hook payload, and ordinary words can carry private meaning the local filter cannot recognize. Choose configured topics if you want to review each phrase before it can leave your device. The hook never opens attachments or transcripts and never sends the full prompt. Set `retrieval` to `false` to disable automatic reads. After updating the plugin, review both hooks again in **Settings → Hooks** before trusting them.

Local state holds project and topic hints and recent turn fingerprints for up to 30 minutes of inactivity. It contains no prompt text or record bodies. A thread can reuse hints after restarting Codex. A checkout, configuration, or account change drops the previous binding. After compaction, the hook can retrieve the last delivered topic once more within that turn. Oversized or malformed input clears hints when the hook can identify the session from its bounded input. Automatic recall requires Codex to dispatch the hook.

## Manual search and saves

Use one Streamient MCP connection. If you already have a working full Streamient MCP connection, disable the bundled one with the policy below and keep using your existing connection. Use your marketplace name if it differs. Keep your existing repository guards. Leave automatic retrieval off for checkouts where a legacy hook already injects Streamient records or requires a recorded MCP tool call. The plugin leaves those guards in place. Its independent reads cannot register a Codex MCP tool receipt.

```toml
[plugins."streamient@local-streamient".mcp_servers.streamient]
enabled = false
```

For a manual search, ask Codex to search Streamient in a named project. For a save, explicitly authorize the content and destination. Sign in to the Streamient MCP connection with the intended account and approve **Read knowledge** and **Modify knowledge** if offered. Decline unexpected permissions. Invoke the bundled `streamient-memory` skill. The save receipt should contain both the record ID and project ID. A pending search index can delay rediscovery. Use the receipt ID to verify the saved item.

## Resume a task in a new thread

Ask Codex to continue the named work. For example, in a test setup with two projects, ask **Continue the Helpmonks and Razuna migration**. The bundled skill can resolve each project through the existing full MCP connection, find the task by phrase, and read each matching checkpoint and its current decisions separately. You can omit IDs. If multiple tasks could match, clarify the task before continuing. Confirm the live branch, changes, test results and approval boundaries before acting.

The opted-in hook can provide a short local hint on a natural resume request and replay that hint once after compaction of that turn. The hint contains no saved content and makes no network request. The skill can use the connected MCP when the hook is ineligible. After compaction, Codex should reread the checkpoint and referenced decisions for the active task. Say **No memory** to opt out of Streamient for that turn.

Ask the coordinator to save a [task checkpoint](./tools#task-checkpoints) in a named project if you want a durable handoff. It can save at a milestone, handoff, approval pause, or completion with your authorization. During read-only planning, explicitly authorize a checkpoint-only save or keep the handoff in chat. Keep secrets and transcripts out. Check the receipt for the project, key, ID, and version.

## Check, troubleshoot, or remove

- In a synthetic project, store a test note containing a decision absent from your chat. Start a new local thread in the opted-in Git checkout, ask about the topic, and check that the answer cites the note ID. Repeat with a second project and a conflicting decision. Disable automatic retrieval and prevent a manual MCP query for the control.
- If the hook adds no context, check its trust state, Node availability, the exact checkout root, file permissions, project IDs, and recall mode. In configured mode, check the exact topic phrase. If you changed accounts or the OAuth grant expired or was revoked, run sign-in again. If sign-in reports contention after a forced shutdown, close Codex and remove the stale `grant.json.lock` in the private plugin directory before retrying. You can also remove the private `sessions` directory to reset local hints.
- Set that repository's `retrieval` to `false` to stop automatic reads. To remove the integration, uninstall the local plugin, remove its marketplace entry, revoke the **Streamient Codex local retrieval** grant in Streamient, and remove the local `~/.config/streamient-codex` directory. If you also used a bundled MCP connection, revoke that OAuth grant separately.

From a Streamient checkout, `pnpm test:codex-plugin` runs synthetic hook and model-request harness checks. The harness simulates context delivery. It does not exercise the live desktop client or grant real access.

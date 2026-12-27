---
title: Streamient Plugin for Claude Code
description: "Install Streamient for Claude Code, enable scoped memory recall, and verify decisions and task checkpoints across Claude Code and Codex."
---

# Streamient Plugin for Claude Code

Use Streamient in Claude Code to recall project memory, verify current decisions, and resume tasks saved in Codex or Claude Code. Both clients need access to the same Streamient project.

## Install locally

The Streamient-maintained package is available as a local build from a Streamient checkout. It has no listing in a published marketplace. Use Claude Code 2.1.358 or later and Node.js 24 or later on macOS or Linux. Make sure `node` is on Claude Code's hook command path.

From the root of a reviewed Streamient checkout, run the following commands. Choose a new marketplace directory with an existing parent. Keep it outside working repositories, at a stable path. Claude Code can load a local marketplace plugin from that path.

```bash
node apps/claude-plugin/pack.mjs "$HOME/Streamient Claude Plugins"
claude plugin validate "$HOME/Streamient Claude Plugins/plugin"
claude plugin marketplace add "$HOME/Streamient Claude Plugins"
claude plugin install streamient@streamient-local
```

Review the plugin's hooks and skill before enabling it. Start a new Claude Code session and check `/plugin` for **Streamient**. To load the package for one session, use `claude --plugin-dir "$HOME/Streamient Claude Plugins/plugin"` without installing it. Use one loading method at a time. The generated package also works from a copied plugin directory and has no Codex dependency.

## Use one Streamient MCP connection

Keep your existing full Streamient MCP connection if you already have one. The plugin does not register an MCP server. To check, run `claude mcp list` from your project directory. If you need a connection, choose your edition.

:::tabs
== Cloud
```bash
claude mcp add --transport http --scope local streamient https://mcp.streamient.com/mcp
```
== Self-Hosted
Use the full `/mcp` URL for your [MCP server](./setup).

```bash
claude mcp add --transport http --scope local streamient https://mcp.your-instance.com/mcp
```
:::

Start Claude Code in the same directory. Open `/mcp` and authenticate if prompted. Verify the Streamient account and requested permissions. Claude Code's `--scope local` limits the connection to you and this checkout. For Streamient lookups, separately confirm the project name and ID. Invoke `/streamient:streamient-memory` or ask Claude to use the skill in the named project.

The skill can search scoped records, verify decisions, and open checkpoints on Cloud and Self-Hosted. A save requires explicit authorization for the content and project in the visible turn and a connection with the relevant permission.

## Opt in to automatic recall

Automatic recall uses a separate Streamient Cloud grant with **Read knowledge** access. Run the setup from your local package and open the consent link it prints. Verify the account and requested permission before approving it. The hook uses the resulting access token for reads. Credential renewal runs separately from the hook.

```bash
node "$HOME/Streamient Claude Plugins/plugin/setup.mjs" login
```

Create `~/.config/streamient-claude/config.json` in the private directory created by setup. Give the file mode `600` and keep it outside Git, including dotfiles repositories. Use the canonical absolute root of each trusted Git checkout as a key. In that checkout, get the path with `cd "$(git rev-parse --show-toplevel)" && pwd -P`. Replace the example path and IDs.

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

- **Derived keywords.** Ask a short question such as **What is our release cadence?** The hook extracts up to three recognized work terms. **Why?** can reuse a recent eligible topic. Use **In beacon, what is our release cadence?** to select the configured Beacon project.
- **Configured topics.** Set `topicMode` to `configured` or omit it. Give each project a `topics` array such as `["release cadence", "build cache"]`. Include only one- to three-word lowercase phrases you are willing to send to Streamient.
- **Shared checkouts.** Set `shared` to `true`, use `derived` mode, and omit `defaultProject`. Start a new task with one configured alias, for example **Beacon: check the release cadence**. For mixed-project work, name each project and ask Claude to use the MCP connection. The hook never searches multiple projects from one prompt.

### Keep recall available during a session

To opt in to renewal, run this command in a foreground terminal alongside Claude Code.

```bash
node "$HOME/Streamient Claude Plugins/plugin/setup.mjs" keep-alive
```

The command renews the same account's read-only grant shortly before the access token expires, typically every 10 minutes. Press Ctrl-C when your Claude session ends. If a renewal is in progress, the command lets it finish saving the replacement grant before it exits. Renewal stops on failure. For manual renewal, run the same command with `renew` in place of `keep-alive`. If the grant is revoked or can no longer be renewed, run `login` again.

### Privacy and limits

The hook sends only the project ID and configured or derived terms for search, plus record IDs or decision keys for verification. It never sends the full prompt, opens attachments or transcripts, or sends Claude credentials. The independent Streamient read token authenticates the request. Use **No memory** for sensitive turns. This clears recall hints for the turn and its follow-ups. The filter skips recognized sensitive language, pasted wrappers, and reported attachments. Ordinary words can still carry private meaning, and Claude Code can dispatch synthetic turns through the same hook. Use configured topics or leave automatic recall off if you need tighter control.

The hook runs within 900 ms and injects up to 600 UTF-8 bytes. Evidence is limited to recent scoped notes, memories, and verified decision references. When the hook verifies a current decision, it shows the decision reference and omits note and memory excerpts. Read the source and verify current decisions before acting. A miss, expired grant, or timeout leaves the turn running. Use a scoped MCP lookup if you need more evidence.

Local hints and turn fingerprints expire after 30 minutes of inactivity. They contain no prompt text or record bodies. A different checkout, account, or config invalidates the prior binding. On resume and after compaction, the hook can recheck the last delivered topic or repeat its checkpoint hint once per event type for that turn. If the access token has expired, the topic stays eligible for the next resume or compaction after renewal, while the local hint is still valid. A new or cleared session starts without hints. Leave automatic recall off where another hook already injects Streamient records. Keep existing workspace policy guards in place.

## Verify across Claude Code and Codex

Use a synthetic project and non-sensitive examples. Each client must be able to access the project by the same Streamient project ID. Create, replace, or revoke decisions through a [full MCP connection](./setup#http-transport) with write permission and access to `set_decision` and `revoke_decision`. The Codex desktop plugin's bundled tool list includes `read_decision`. Use a full connection in the client that makes the changes.

1. In the client with the full write-capable connection, explicitly authorize saving a test decision such as **In Atlas, set the release-cadence decision to “review on Thursday.”** Verify its project, key, record ID, and version. If you created it in Claude Code, use `read_decision` in Codex to verify the same record.
2. Start a fresh Claude Code session in the configured checkout. Ask **What is our release cadence?** without naming the answer. Verify the cited decision with `read_decision`. Repeat against another configured project with a conflicting decision, then say **No memory** and ask **Why?** to verify that the hook stopped supplying project evidence. Use Claude Code's hook debug log to distinguish automatic context from a manual MCP read.
3. Have the authorized coordinator save a [test checkpoint](./tools#task-checkpoints) for **Atlas migration** that references the decision and includes an approval boundary. Verify the project, task key, ID, and version. In a fresh session, ask **Continue the Atlas migration**. Claude should find and read the matching current checkpoint and its referenced decision in Atlas before taking action. To check the opposite direction, save the authorized checkpoint in Claude Code and resume it in [Codex](./codex-desktop).
4. Through the full write-capable connection, explicitly authorize replacing or revoking the test decision. Read the current version before the change. Resume or compact the Claude session. Verify that Claude checks the current version and state and treats the earlier choice as history. Confirm live work and approval before continuing. A checkpoint never grants approval.

## Disable or remove

- To disable automatic recall, set the checkout's `retrieval` to `false`. To reset local hints, close the session and remove `~/.config/streamient-claude/sessions`.
- To disable the whole plugin, run `claude plugin disable streamient@streamient-local` and start a new session. If you loaded it for one session, omit `--plugin-dir` next time.
- To remove it, run `claude plugin uninstall streamient@streamient-local` and `claude plugin marketplace remove streamient-local`. Revoke **Streamient Claude Code local retrieval** in Streamient and remove `~/.config/streamient-claude` and the local build. Manage the existing MCP connection separately if you also want to remove manual access.

See the [Claude Code hook reference](https://code.claude.com/docs/en/hooks), [plugin installation guide](https://code.claude.com/docs/en/plugins/install), and [Streamient MCP tool reference](./tools).

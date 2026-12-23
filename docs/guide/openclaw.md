---
title: OpenClaw memory and knowledge integration
description: "Use Streamient as OpenClaw’s memory provider, add project search to Memory Core, or look up notes and sources alongside Knowledge."
---

# Use Streamient with OpenClaw

Choose one plugin for your Gateway. Both can search project notes, memories, saved URLs and crawled pages. Both can follow links between records.

| Goal | Plugin | OpenClaw memory slot |
| --- | --- | --- |
| Store decisions in Streamient before context compaction | Streamient Memory | `streamient-memory` |
| Search local memory and a shared project together | Streamient Companion | `memory-core` |
| Look up Streamient sources alongside Knowledge | Streamient Companion | `knowledge` |

## Install from source

Use OpenClaw 2026.12.18 or later and a current, patched Node.js version. Review the [plugin code and installation instructions](https://github.com/streamient/openclaw-plugin) before installing. Back up your OpenClaw configuration. The provider applies to the whole Gateway, so map each agent that needs access.

Create a [personal access token](/api/authentication#access-token-personal-token) and set `STREAMIENT_ACCESS_TOKEN` in the Gateway process environment. Keep it out of chat, config files and Git. Choose a dedicated account with access only to the projects you need. Use `list_projects` in [Streamient MCP](/mcp/) to find the project ID.

:::tabs
== Cloud
The plugin uses `https://app.streamient.com` by default.
== Self-Hosted
Set `baseUrl` inside the plugin's `config` to your trusted HTTPS origin, such as `https://your-instance.com`. Omit `/api/v1`.
:::

## Replace memory

Merge this example into your OpenClaw configuration. Replace `main` and the sample project ID. If you use a plugin allowlist, include `streamient-memory`.

```json
{
    "plugins": {
        "slots": { "memory": "streamient-memory" },
        "entries": {
            "streamient-memory": {
                "enabled": true,
                "config": {
                    "projects": { "main": "111111111111111111111111" },
                    "writes": true
                }
            }
        }
    }
}
```

Restart the Gateway. Run `openclaw gateway call memory.status --json` and check for `streamient-memory` and `ready`. Ask the agent to remember a decision, then check the selected project. Writes are off by default. Enabling them lets the agent save memories and gives OpenClaw a tool to save durable facts before compaction. Your existing local files stay in place.

## Enhance Memory Core

Keep `memory-core` selected and enable `memory.search.enabled`. Configure the companion under `plugins.entries`.

```json
{
    "streamient-companion": {
        "enabled": true,
        "config": {
            "projects": { "main": "111111111111111111111111" },
            "sharedProjects": { "main": "222222222222222222222222" }
        }
    }
}
```

**Use a separate project for shared search.** Any non-sandboxed session of the mapped agent with access to Memory Core search can query it, including group chats. Omit `sharedProjects` to keep Streamient lookups private. Ask the agent to use `memory_search` with `corpus: "all"` for combined results. Use `memory_get` with `corpus: "wiki"` for a returned `streamient/` path.

## Keep Knowledge

Keep `knowledge` selected. Use the same companion configuration with only `projects`. Ask the agent to find a decision with `streamient_search`, read it with `streamient_get` and check related sources with `streamient_links`. Records remain in Streamient. The plugin does not copy them into the Knowledge vault.

## Enable automatic recall

In either plugin entry, set `config.autoRecall` to `true` and allow both `hooks.allowConversationAccess` and `hooks.allowPromptModification`. This sends up to 1,000 characters of the current request to Streamient and adds up to three results to the model context. Leave it off for sensitive conversations. If the search fails, the turn continues.

Private tools and automatic recall require a direct owner conversation with a trusted OpenClaw memory audience. They stay off in groups, sandboxes and sessions without that identity. Authorized Gateway operators can also read provider records through the memory API. Project selection controls the plugin only. Check permissions separately for any MCP server connected to the same agent.

To switch back, disable the plugin and restore your previous memory slot and search settings. Restart the Gateway. This keeps all records saved in Streamient.

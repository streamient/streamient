---
title: OpenClaw plugins and automatic project routing
description: "Install Streamient Memory or Companion from ClawHub. Configure private recall, route OpenClaw chats by project and verify where decisions are saved."
---

# Use Streamient with OpenClaw

Ask “In Mailtwine, how does provider sync work?” and the plugin searches your Mailtwine project. Ask “What about permissions?” to continue there. Switch to Razuna by naming it. A personal question can use a separate, private project.

## Choose one ClawHub package

An OpenClaw Gateway has one memory slot. Choose **one** package for the Gateway. Both support private project routing, automatic recall and tools for reading notes, memories, saved URLs and crawled pages.

| What you want | ClawHub package | `plugins.slots.memory` |
| --- | --- | --- |
| Let Streamient handle memory and pre-compaction saves | [Streamient Memory](https://clawhub.ai/streamient/plugins/streamient-memory) | `streamient-memory` |
| Keep local memory and optionally search a shared project with it | [Streamient Companion](https://clawhub.ai/streamient/plugins/streamient-companion) | `memory-core` |
| Keep the Knowledge vault and look up Streamient sources alongside it | [Streamient Companion](https://clawhub.ai/streamient/plugins/streamient-companion) | `knowledge` |

### Install from ClawHub

These examples use plugin version 0.2.0 and OpenClaw 2026.12.18 or later. Back up your Gateway configuration and review the [plugin source](https://github.com/streamient/openclaw-plugin) and [OpenClaw installation options](https://docs.openclaw.ai/cli/plugins). The commands accept the package's declared capabilities and leave activation to the configuration below.

**Streamient Memory**

```sh
openclaw plugins install --accept-capabilities --no-enable clawhub:@streamient/openclaw-plugin@0.2.0
```

**Streamient Companion**

```sh
openclaw plugins install --accept-capabilities --no-enable clawhub:@streamient/openclaw-companion@0.2.0
```

### Connect your projects

1. Create a [personal access token](/api/authentication#access-token-personal-token) using an account with access only to the projects you need.
2. Set `STREAMIENT_ACCESS_TOKEN` in the environment of the process that runs the Gateway. Keep it out of prompts, configuration files and Git.
3. Use `list_projects` in [Streamient MCP](/mcp/) to find the project IDs. Pick a private default for each agent and a separate project for each product.
4. Merge the relevant example into your existing configuration. Replace `neo` with your agent ID everywhere, including both map keys. Replace every sample ID. If you use `plugins.allow`, add the plugin ID from `plugins.entries`.

:::tabs
== Cloud
The plugin connects to `https://app.streamient.com` by default.
== Self-Hosted
Add `"baseUrl": "https://your-instance.com"` inside the plugin's `config`. Use your trusted HTTPS origin without `/api/v1`.
:::

## Replace memory

This example gives an agent called Neo a private default and two named projects. It enables automatic recall and starts with writes off.

```json
{
    "plugins": {
        "slots": { "memory": "streamient-memory" },
        "entries": {
            "streamient-memory": {
                "enabled": true,
                "hooks": {
                    "allowConversationAccess": true,
                    "allowPromptModification": true
                },
                "config": {
                    "projects": { "neo": "111111111111111111111111" },
                    "routes": {
                        "neo": [
                            {
                                "name": "Mailtwine",
                                "aliases": ["Mail Twine"],
                                "projectId": "222222222222222222222222"
                            },
                            {
                                "name": "Razuna",
                                "projectId": "333333333333333333333333"
                            }
                        ]
                    },
                    "autoRecall": true,
                    "writes": false
                }
            }
        }
    }
}
```

Each route needs a unique project ID and name. Aliases are optional. Add more entries to the same array for other products. For a single private project, omit `routes`. The plugin chooses the project before the model answers. You don't need a routing prompt.

## Enhance Memory Core

For Companion, keep the existing memory slot. The following configuration searches a private project by default and switches to Helpmonks when you name it. You can reuse the entire `routes` map from the [Memory example](#replace-memory) instead.

```json
{
    "plugins": {
        "slots": { "memory": "memory-core" },
        "entries": {
            "streamient-companion": {
                "enabled": true,
                "hooks": {
                    "allowConversationAccess": true,
                    "allowPromptModification": true
                },
                "config": {
                    "projects": { "neo": "111111111111111111111111" },
                    "routes": {
                        "neo": [
                            {
                                "name": "Helpmonks",
                                "projectId": "444444444444444444444444"
                            }
                        ]
                    },
                    "autoRecall": true
                }
            }
        }
    }
}
```

For optional **combined search**, enable `memory.search.enabled` and add `"sharedProjects": { "neo": "555555555555555555555555" }` inside the companion's `config`. Ask the agent to call `memory_search` with `corpus: "all"`. For a returned `streamient/` path, use `memory_get` with `corpus: "wiki"`.

::: warning Choose a separate shared project
Any non-sandboxed session of that agent with Memory Core search access can query the shared project, including group chats. Never reuse a private or routed project for it. Omit `sharedProjects` for private use.
:::

## Keep Knowledge

Use the Companion example with `"memory": "knowledge"` under `plugins.slots`. Omit `sharedProjects`. Ask “In Helpmonks, find the mailbox assignment workflow and compare it with the instructions in our Knowledge vault.” The agent can call `streamient_search`, read a result with `streamient_get` and follow related sources with `streamient_links`. Records stay in Streamient.

## Enable automatic recall

Both examples turn on `config.autoRecall` and grant the two hook permissions. With routing enabled, the plugin uses conversation access to select the project. Prompt modification lets it supply the results to the model. To keep routing and search only on request, set `autoRecall` to `false`.

On an eligible turn, automatic recall sends up to 1,000 characters of the request to Streamient. It can include sensitive text. The private default searches memories and notes. Named projects also search saved URLs and crawled pages. Each project can contribute up to three excerpts. If a search times out after three seconds or fails, the chat continues. There is no automatic global fallback.

Private tools and recall require a direct, non-sandboxed chat that OpenClaw verifies as belonging to the agent's owner. Some embedded Memory Core sessions lack this identity. Shared search can still work there. Authorized Gateway operator lookups use the default project. In routed chats, the plugin checks calls to the MCP server named `Streamient` and blocks requests it cannot verify against the active project. Connections under other names, scheduled jobs and other clients retain their own permissions.

## Test automatic project routing

Validate the configuration and restart the Gateway after installing a package or changing its environment.

```sh
openclaw config validate
openclaw gateway restart
```

With Streamient Memory, check the provider for your agent. Replace `neo` if needed. Expect `streamient-memory` and `ready`. Companion leaves your existing provider active.

```sh
openclaw gateway call memory.status --params '{"agentId":"neo"}' --json
```

Use the two-project example in a fresh private chat. Ask for a source title and record ID, then check that record in Streamient. A ready provider alone cannot verify routing.

| Message in the same chat | Expected project |
| --- | --- |
| “In Mail Twine, how does provider sync work?” | Mailtwine, via its alias |
| “And what about provider sync for new addresses?” | Mailtwine |
| “In Razuna, who can share a folder?” | Razuna |
| “Compare both products on access permissions.” | Razuna and Mailtwine, searched separately, read-only |
| “Back to personal. Where do I keep my assistant memories?” | Neo's private default |

A leading phrase such as “In Razuna,” takes priority over later mentions. The plugin ignores names in quoted examples, code spans, fenced code, email addresses and links. It recognizes common English follow-up phrases and keeps recent project choices in memory. After a reload, or when a follow-up is unclear, repeat the product name. Unrecognized requests fall back to the private default.

## Save a decision and check it

Writes default to off. Choose a project you can safely use for testing. Confirm its name matches a configured route before enabling writes. An unknown name can send the save to the private default.

1. Set `config.writes` to `true` in the selected plugin entry and validate the configuration again.
2. With the Memory example, try “In Razuna, use `streamient_remember` to save our decision to review shared links every Friday.” With the Companion example, try “In Helpmonks, use `streamient_remember` to save our decision to review unassigned mail every Friday.”
3. Check the record in the intended project. If search hasn't picked up a new record yet, check the receipt ID before retrying a save.
4. Start a fresh chat. Ask “In Razuna, when do we review shared links?” or “In Helpmonks, when do we review unassigned mail?” to match the route you tested.

Only Streamient Memory can handle OpenClaw's pre-compaction saves. The runtime must issue a memory flush and the model decides what to keep. For a routed save, the model supplies the complete original user message in `userExcerpt`. The plugin verifies the destination against the transcript and skips ambiguous saves. A runtime that handles compaction itself may never issue the flush. Companion leaves that step to the current provider.

To switch back, disable the plugin, restore your previous memory slot and search settings, and restart the Gateway. Existing local files and saved Streamient records stay in place.

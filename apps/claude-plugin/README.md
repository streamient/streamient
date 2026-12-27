# Streamient for Claude Code

Streamient adds project-scoped memory recall to Claude Code. Automatic recall is off until you authorize read-only Streamient Cloud access and configure a trusted checkout. The bundled skill uses your existing Streamient MCP connection for scoped lookups, checkpoint discovery, and explicitly approved saves.

Use Node.js 24 or later and Claude Code 2.1.358 or later on macOS or Linux. From a Streamient checkout, run `node apps/claude-plugin/pack.mjs <new-marketplace-directory>` to build a local marketplace. The generated `plugin/` directory is self-contained. See the [Claude Code setup guide](https://docs.streamient.com/mcp/claude-code) for installation, opt-in, renewal, verification, and removal.

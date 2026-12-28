import { CommandRegistry } from './command-registry.js';

export class CommandReferenceRenderer {
	constructor(registry = new CommandRegistry()) {
		this.registry = registry;
	}

	render() {
		const rows = this.registry.allCommands().map((command) => {
			const positionals = command.positionals.map((name) => `<${name.replace(/_/g, '-')}>`).join(' ');
			const usage = `streamient-cli ${command.group} ${command.name}${positionals ? ` ${positionals}` : ''}`;
			return `| \`${command.group}\` | \`${command.name}\` | \`${command.tool}\` | \`${usage}\` | ${command.description} |`;
		});
		return `---
title: Streamient CLI Command Reference
description: "Reference all ${rows.length} Streamient CLI commands for notes, memories, knowledge, URLs, emails, projects, graph links, and Git sync."
---

# CLI Command Reference

This reference is generated from the Streamient CLI alias registry. The ${rows.length} aliases cover the baseline MCP tool catalog.

Run \`streamient-cli <group> <command> --help\` with \`STREAMIENT_CLI_ACCESS_TOKEN\` set to load the current options, required fields, types, and enum values directly from the connected MCP server.

| Group | Command | MCP tool | Usage | Description |
| --- | --- | --- | --- | --- |
${rows.join('\n')}

Search commands default to five results per collection on updated servers. Use \`--per-page\` to override and \`--page\` where supported to paginate. Read relevant full records before deciding; see [Agent Configuration](../mcp/agents).

## Generic tool access

When task checkpoints are enabled, use \`streamient-cli tools call\` to invoke the two additional MCP tools, \`read_checkpoint\` and \`set_checkpoint\`. On Pro and Team, use the full MCP endpoint to read project activity. Pass \`--cursor\` with the returned \`next_cursor\` to continue in the same project.

\`\`\`fish
streamient-cli tools list
streamient-cli tools describe search_knowledge
streamient-cli tools call read_project_activity --project-id 507f1f77bcf86cd799439011
streamient-cli tools call search_knowledge --input '{"query":"release decision"}'
\`\`\`

See [Using the CLI](./using) for flags, JSON and file input, safety confirmation, output formats, and automation examples.
`;
	}
}

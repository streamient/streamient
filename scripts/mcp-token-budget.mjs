#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../apps/mcp/lib/registration.js';
import { MCP_TOOL_PROFILES } from '../apps/mcp/tools/profile.js';

function estimateTokensFromChars(chars) {
    return Math.ceil(chars / 4);
}

const labelArgIndex = process.argv.indexOf('--label');
const label = labelArgIndex >= 0 ? process.argv[labelArgIndex + 1] : 'current';
const profileArgIndex = process.argv.indexOf('--profile');
const profile = profileArgIndex >= 0 ? process.argv[profileArgIndex + 1] : MCP_TOOL_PROFILES.FULL;
const server = buildMcpServer({}, { toolProfile: profile });
const client = new Client({ name: 'token-budget', version: '1' });
const [local, remote] = InMemoryTransport.createLinkedPair();
await server.connect(remote);
await client.connect(local);
const { tools } = await client.listTools();
const toolChars = JSON.stringify(tools).length;
const instructionsChars = client.getInstructions()?.length || 0;
await client.close();
await server.close();
const result = {
    label,
    profile,
    generated_at: new Date().toISOString(),
    token_estimator: 'ceil(chars / 4)',
    instructions: {
        chars: instructionsChars,
        estimated_tokens: estimateTokensFromChars(instructionsChars),
    },
    tools: {
        count: tools.length,
        chars: toolChars,
        estimated_tokens: estimateTokensFromChars(toolChars),
        names: tools.map((tool) => tool.name),
    },
    total: {
        chars: instructionsChars + toolChars,
        estimated_tokens: estimateTokensFromChars(instructionsChars + toolChars),
    },
};

console.log(JSON.stringify(result, null, 2));

import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createMcpToolCatalog } from '../tools/catalog.js';
import { MCP_TOOL_PROFILES } from '../tools/profile.js';
import { buildInstructions } from '../instructions.js';
import { getRequiredScopesForTool } from '../../../modules/oauth.js';

// Catalog handlers close over the API. Keep credentials out of the cached
// definitions, even when concurrent requests use different accounts.
const currentApi = new AsyncLocalStorage();
const scopedApi = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, (...args) => currentApi.getStore()[method](...args)]));
const definitions = new Map();
const defaultProjectTools = new Set(['create_note', 'store_memory', 'save_url', 'ingest_email', 'suggest_memory_tags', 'list_git_repos', 'add_git_repo']);

export function needsDefaultProject(request) {
	if (Array.isArray(request)) return request.some(needsDefaultProject);
	return request?.method === 'tools/call' && defaultProjectTools.has(request.params?.name) && !request.params?.arguments?.project_id;
}

function getDefinitions({ toolProfile = MCP_TOOL_PROFILES.FULL, emailFeatureEnabled = true, gitSyncFeatureEnabled = true }) {
	if (!Object.values(MCP_TOOL_PROFILES).includes(toolProfile)) throw new Error('Invalid tool profile');
	const key = toolProfile === MCP_TOOL_PROFILES.APP ? toolProfile : [toolProfile, Boolean(emailFeatureEnabled), Boolean(gitSyncFeatureEnabled)].join(':');
	if (!definitions.has(key)) {
		const tools = createMcpToolCatalog(scopedApi, { toolProfile, emailFeatureEnabled, gitSyncFeatureEnabled });
		const entries = Object.entries(tools).map(([name, { handler, inputSchema, outputSchema, _meta, ...metadata }]) => {
			const securitySchemes = [{ type: 'oauth2', scopes: getRequiredScopesForTool(name) }];
			const config = { ...metadata, inputSchema: z.object(inputSchema), outputSchema: z.object(outputSchema), _meta: { ..._meta, securitySchemes } };
			return { name, handler, config };
		});
		definitions.set(key, { entries, instructions: buildInstructions(tools) });
	}
	return definitions.get(key);
}

export function buildMcpServer(api, options = {}) {
	const { defaultProjectId, wrapHandler, serverInfo = { name: 'streamient', version: '0.1.0' } } = options;
	const { entries, instructions } = getDefinitions(options);
	const server = new McpServer(serverInfo, { instructions });
	for (const { name, handler, config } of entries) {
		const run = (params, extra) => {
			if (defaultProjectId && defaultProjectTools.has(name) && !params?.project_id) params = { ...params, project_id: defaultProjectId };
			return currentApi.run(api, handler, params, extra);
		};
		server.registerTool(name, config, wrapHandler ? wrapHandler(name, run, server) : run);
	}
	return server;
}

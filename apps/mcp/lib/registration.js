import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiError, toolError } from './errors.js';
import { createMcpToolCatalog } from '../tools/catalog.js';
import { MCP_TOOL_PROFILES } from '../tools/profile.js';
import { MCP_RETRIEVAL_VERSION } from '../tools/retrieval.js';
import { buildInstructions } from '../instructions.js';
import { getRequiredScopesForTool } from '../../../modules/oauth.js';

// Catalog handlers close over the API. Keep credentials out of the cached
// definitions, even when concurrent requests use different accounts.
const currentApi = new AsyncLocalStorage();
const scopedApi = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, (...args) => {
	const { api, signal } = currentApi.getStore();
	return api[method](...args, signal);
}]));
Object.defineProperty(scopedApi, 'directSearch', { get: () => currentApi.getStore()?.api.directSearch });
const definitions = new Map();
const defaultProjectTools = new Set(['create_note', 'store_memory', 'set_decision', 'revoke_decision', 'read_decision', 'read_decision_history', 'save_url', 'ingest_email', 'suggest_memory_tags', 'list_git_repos', 'add_git_repo']);
const directReads = new Set(['read_note', 'read_memory', 'read_email', 'read_url', 'read_page', 'read_vault_file', 'list_emails', 'list_projects', 'get_project', 'get_graph', 'get_links', 'traverse_graph', 'get_email_thread']);
const compactWrites = new Set(['create_note', 'update_note', 'store_memory', 'update_memory']);
const versionedRequests = new Set(['read_url', 'save_url', 'update_url', 'get_graph', 'get_email_thread', 'get_links', 'traverse_graph', 'get_project', 'list_projects']);
const passageSearches = new Set(['search_knowledge', 'search_notes', 'search_memory', 'recall_memory']);

export function needsDefaultProject(request) {
	if (Array.isArray(request)) return request.some(needsDefaultProject);
	return request?.method === 'tools/call' && defaultProjectTools.has(request.params?.name) && !request.params?.arguments?.project_id;
}

function requiredRetrievalVersion(name, params = {}) {
	if (params.full_metadata !== undefined || (name === 'update_url' && params.expected_updated_at !== undefined)) return 5;
	if (params.idempotency_key !== undefined || (name.startsWith('delete_') && params.expected_updated_at !== undefined)) return 5;
	if (['read_note', 'read_memory', 'read_email'].includes(name) && (params.offset !== undefined || params.limit !== undefined)) return 5;
	if ((name === 'list_emails' && params.cursor !== undefined) || (name === 'ingest_email' && params.return_full !== undefined)) return 5;
	if (params.attachment_only !== undefined || params.return_full !== undefined || (['get_links', 'traverse_graph'].includes(name) && (params.page !== undefined || params.limit !== undefined || params.include_connected_ids !== undefined))) return 4;
	if ((name === 'read_url' && (params.offset !== undefined || params.limit !== undefined)) || (name === 'get_graph' && (params.node_limit !== undefined || params.edge_limit !== undefined)) || (name === 'get_email_thread' && (params.page !== undefined || params.limit !== undefined))) return 3;
	if ((name !== 'read_project_activity' && params.cursor !== undefined) || (name === 'read_email' && (params.include_attachment_text !== undefined || params.attachment_offset !== undefined || params.attachment_limit !== undefined))) return 2;
	if (params.expected_updated_at || name === 'read_page' || name === 'read_vault_file') return 1;
	const search = name.startsWith('search_') || name === 'recall_memory';
	if (search && (params.mode || params.page || params.tags || params.types || params.max_results || (params.project_id && name !== 'search_knowledge'))) return 1;
	return 0;
}

const baseline = { emailFeatureEnabled: false, gitSyncFeatureEnabled: false, retrievalVersion: 0, cacheHit: false };

// A single tool with no flags, default lookup or version negotiation can
// authenticate at its own API endpoint. Never reuse a previous grant.
// Bare searches use the legacy projection when the API version is unknown.
export function directToolOptions(body, toolProfile, version) {
	if (body?.method !== 'tools/call' || body.id == null || needsDefaultProject(body)) return;
	const name = body.params?.name;
	const search = typeof name === 'string' && (name.startsWith('search_') || name === 'recall_memory');
	if ((version >= 4 && search) || (version >= 5 && directReads.has(name))) {
		const direct = { ...baseline, retrievalVersion: version, emailFeatureEnabled: true, directSearch: search };
		if (getDefinitions({ ...direct, toolProfile }).entries.some(entry => entry.name === name)) return direct;
	}
	if (!getDefinitions({ ...baseline, toolProfile }).entries.some(entry => entry.name === name)) return;
	if (version === undefined && passageSearches.has(name) &&
		(Object.hasOwn(body.params.arguments ?? {}, 'include_passages') || body.params._meta?.['com.streamient/include_passages'] === true)) return;
	if (versionedRequests.has(name) || (version === undefined && compactWrites.has(name))) return;
	if (!requiredRetrievalVersion(name, body.params.arguments || {})) return version >= 4 ? { ...baseline, retrievalVersion: version } : baseline;
}

function getDefinitions({ toolProfile = MCP_TOOL_PROFILES.FULL, emailFeatureEnabled = true, gitSyncFeatureEnabled = true, checkpointFeatureEnabled = false, projectActivityFeatureEnabled = false, retrievalVersion }) {
	if (!Object.values(MCP_TOOL_PROFILES).includes(toolProfile)) throw new Error('Invalid tool profile');
	const key = (toolProfile === MCP_TOOL_PROFILES.APP ? [toolProfile, retrievalVersion] : [toolProfile, retrievalVersion, Boolean(emailFeatureEnabled), Boolean(gitSyncFeatureEnabled), Boolean(checkpointFeatureEnabled), Boolean(projectActivityFeatureEnabled)]).join(':');
	if (!definitions.has(key)) {
		const tools = createMcpToolCatalog(scopedApi, { toolProfile, emailFeatureEnabled, gitSyncFeatureEnabled, checkpointFeatureEnabled, projectActivityFeatureEnabled, retrievalVersion });
		const entries = Object.entries(tools).map(([name, { handler, inputSchema, outputSchema, _meta, ...metadata }]) => {
			const securitySchemes = [{ type: 'oauth2', scopes: getRequiredScopesForTool(name) }];
			const config = { ...metadata, inputSchema: z.strictObject(inputSchema), outputSchema: z.object(outputSchema), _meta: { ..._meta, securitySchemes } };
			return { name, handler, config };
		});
		definitions.set(key, { entries, instructions: buildInstructions(tools, retrievalVersion) });
	}
	return definitions.get(key);
}

export function buildMcpServer(api, options = {}) {
	const { defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION, wrapHandler, serverInfo = { name: 'streamient', version: '0.1.0' } } = options;
	const { entries, instructions } = getDefinitions({ ...options, retrievalVersion });
	const capabilities = { experimental: { 'streamient/retrieval': { version: retrievalVersion } } };
	const server = new McpServer(serverInfo, { instructions, capabilities });
	for (const { name, handler, config } of entries) {
		const run = (params, extra) => {
			if (defaultProjectId && defaultProjectTools.has(name) && !params?.project_id) params = { ...params, project_id: defaultProjectId };
			return currentApi.run({ api, signal: extra.signal }, handler, params, extra);
		};
		const invoke = wrapHandler ? wrapHandler(name, run, server) : run;
		server.registerTool(name, config, async (params, extra) => {
			const required = requiredRetrievalVersion(name, params);
			if (required > retrievalVersion) return toolError(name, 'unsupported_retrieval_version', `This operation requires an updated Streamient API (retrieval v${required}, connected v${retrievalVersion}). Upgrade the server and reconnect.`);
			try {
				return await invoke(params, extra);
			} catch (err) {
				if (err instanceof ApiError && err.status === 404 && api.directSearch && (name.startsWith('search_') || name === 'recall_memory')) return toolError(name, 'unsupported_retrieval_version', 'The v4 search endpoint is unavailable. Check the API version and reconnect.');
				if (err instanceof ApiError) return toolError(name, err.code, err.message, err);
				return toolError(name, 'tool_failed', 'Streamient could not complete this operation.');
			}
		});
	}
	return server;
}

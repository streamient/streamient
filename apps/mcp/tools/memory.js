import { z } from 'zod';
import { slimChatResults } from './search-results.js';
import { READ_ONLY, WRITE_INTERNAL, OVERWRITE_INTERNAL, MCP_JSON_OUTPUT_SCHEMA, compactWrite, mcpIndexedWrite, mcpJson, writeResponseSchema } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, MCP_CREATE_KEY, MCP_OPTIONAL_WINDOW, textWindow, MCP_RETRIEVAL_VERSION, deleteRecord, mcpSearchTool } from './retrieval.js';

const decisionInput = {
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
  project_id: z.string().regex(/^[a-f0-9]{24}$/).optional().describe('Omit for the default project'),
};

function decisionTools(api, defaultProjectId) {
  const path = ({ key, project_id, offset, limit }, suffix = '') => {
    const params = new URLSearchParams();
    const project = project_id || defaultProjectId;
    if (project) params.set('project_id', project);
    if (offset !== undefined) params.set('offset', offset);
    if (limit !== undefined) params.set('limit', limit);
    return '/decisions/' + key + suffix + (params.size ? '?' + params : '');
  };
  return {
    read_decision: {
      description: 'Read a decision by key, including its version and current state.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: decisionInput,
      handler: async (args) => mcpJson((await api.get(path(args))).decision),
    },
    read_decision_history: {
      description: 'Explicitly read current, superseded and revoked choices for a decision key.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: { ...decisionInput, offset: z.number().int().min(0).max(2147483647).optional(), limit: z.number().int().min(1).max(100).optional() },
      handler: async (args) => mcpJson((await api.get(path(args, '/history'))).decision),
    },
    set_decision: {
      description: 'Declare or explicitly replace the current choice for a key. Use expected_version 0 for a new key.',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: { ...decisionInput, expected_version: z.number().int().min(0), title: z.string().min(1).max(300), content: z.string().min(1).max(16000), tags: z.array(z.string().min(1).max(200)).max(30).optional() },
      handler: async ({ key, project_id, ...data }) => mcpJson((await api.put(path({ key, project_id }), data)).decision),
    },
    revoke_decision: {
      description: 'Revoke the current choice for a key. Earlier choices stay in history.',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: { ...decisionInput, expected_version: z.number().int().min(1) },
      handler: async ({ expected_version, ...args }) => mcpJson((await api.post(path(args, '/revoke'), { expected_version })).decision),
    },
  };
}

const BROAD_CHAT_ACTION = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/**
 * MCP tool definitions: Memory
 */
export function memoryTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
  const recallMemory = mcpSearchTool(api, '/memories/search', 'Search memories for decisions, history and preferences. per_page defaults to 5.', 'memory', retrievalVersion);

  const compact = retrievalVersion >= 4;
  return {
    ...decisionTools(api, defaultProjectId),
    store_memory: {
      description: 'Store a lesson or other unversioned context',
      annotations: WRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        ...(compact ? writeResponseSchema : {}),
        ...(retrievalVersion >= 5 ? { idempotency_key: MCP_CREATE_KEY } : {}),
        title: z.string(),
        content: z.string(),
        tags: z.array(z.string()).optional(),
        source: z.string().optional().describe('Where this memory came from'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
      },
      handler: async (args) => {
        const { project_id, return_full, ...rest } = args;
        const receipt = compact && !return_full;
        const { memory } = await api.post(`/memories${rest.idempotency_key ? '/idempotent' : ''}${receipt ? '?mcp=compact' : ''}`, { ...rest, project: project_id || defaultProjectId });
        return mcpIndexedWrite(receipt ? compactWrite(memory) : memory, { versioned: true });
      },
    },

    recall_memory: recallMemory,

    search_memory: { ...recallMemory, description: `Alias for recall_memory. ${recallMemory.description}` },

    read_memory: {
      description: 'Read a specific memory by ID',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        ...(retrievalVersion >= 5 ? MCP_OPTIONAL_WINDOW : {}),
        id: z.string().regex(/^(?:decision-)?[a-f0-9]{24}$/, 'Expected a memory or decision ID'),
      },
      handler: async (args) => {
        const { memory } = await api.get(`/memories/${args.id}?mcp=true${textWindow(args)}`);
        return mcpJson(memory, { versioned: true });
      },
    },

    update_memory: {
      description: 'Update at least one field on an existing memory',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(compact ? writeResponseSchema : {}),
        title: z.string().optional(),
        content: z.string().optional(),
        ...(retrievalVersion >= 1 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
        tags: z.array(z.string()).optional(),
      },
      handler: async (args) => {
        const { id, return_full, ...data } = args;
        const receipt = compact && !return_full;
        const { memory } = await api.put(`/memories/${id}${receipt ? '?mcp=compact' : ''}`, data);
        return mcpIndexedWrite(receipt ? compactWrite(memory) : memory, { versioned: true });
      },
    },

    delete_memory: {
      description: 'Delete a memory by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(retrievalVersion >= 5 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
      },
      handler: (args) => deleteRecord(api, 'memories', args, 'Memory deleted'),
    },

    suggest_memory_tags: {
      description: 'Find existing memory tags by prefix for reuse.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        query: z.string().optional(),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum tags to return (default 50, max 100)'),
      },
      handler: async (args = {}) => {
        const params = new URLSearchParams();
        const projectId = args.project_id || defaultProjectId;

        if (projectId) params.set('project', projectId);
        if (args.query) params.set('q', args.query);
        if (args.limit) params.set('limit', String(args.limit));

        const qs = params.toString();
        const { tags } = await api.get(`/memories/tags/suggest${qs ? `?${qs}` : ''}`);
        return mcpJson(tags);
      },
    },

    search_knowledge: mcpSearchTool(api, '/search/knowledge', 'Search across collections. Use this first for retrieval. per_page defaults to 5 per collection.', undefined, retrievalVersion),

    chat: {
      description: 'Chat with context. Can search, analyze and create items. Use read_tool and read_args on a result for the full record.',
      annotations: BROAD_CHAT_ACTION,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        query: z.string().describe('Message, query or command'),
        conversation_id: z.string().optional().describe('Continue an existing conversation (optional)'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Scope search/actions to a project (optional)'),
      },
      handler: async (args) => {
        const res = await api.post('/chat', {
          query: args.query,
          conversation_id: args.conversation_id,
          project_id: args.project_id,
        });
        const { mcp_retrieval_version, ...response } = res;
        if (!mcp_retrieval_version && Array.isArray(response.results)) response.results = slimChatResults(response.results, retrievalVersion);
        return mcpJson(response);
      },
    },
  };
}

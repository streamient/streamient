import { z } from 'zod';
import { slimChatResults } from './search-results.js';
import { READ_ONLY, WRITE_INTERNAL, OVERWRITE_INTERNAL, MCP_JSON_OUTPUT_SCHEMA, compactWrite, mcpIndexedWrite, mcpJson, writeResponseSchema } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, MCP_CREATE_KEY, MCP_OPTIONAL_WINDOW, textWindow, MCP_RETRIEVAL_VERSION, deleteRecord, mcpSearchTool } from './retrieval.js';

const BROAD_CHAT_ACTION = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/**
 * MCP tool definitions: Memory
 */
export function memoryTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
  const recallMemory = mcpSearchTool(api, '/memories/search', 'Search memories for decisions, history and preferences. per_page defaults to 5.', 'memory', retrievalVersion);

  const compact = retrievalVersion >= 4;
  return {
    store_memory: {
      description: 'Store a decision, lesson or context',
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
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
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

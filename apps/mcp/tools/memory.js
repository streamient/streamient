import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const BROAD_CHAT_ACTION = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/**
 * MCP tool definitions: Memory
 */
export function memoryTools(api, defaultProjectId) {
  const recallMemory = mcpSearchTool(api, '/memories/search', 'Search memories for prior decisions, debugging history, user preferences, and task outcomes. per_page defaults to 5. Read relevant records and refine weak results.', 'memory');

  return {
    store_memory: {
      description: 'Store a new memory — use this to persist important conversation context, decisions, or learnings',
      annotations: WRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        title: z.string().describe('Memory title/subject'),
        content: z.string().describe('Memory content'),
        tags: z.array(z.string()).optional().describe('Tags for categorization'),
        source: z.string().optional().describe('Where this memory came from'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID (defaults to the default project)'),
      },
      handler: async (args) => {
        const { project_id, ...rest } = args;
        const { memory } = await api.post('/memories', { ...rest, project: project_id || defaultProjectId });
        return mcpJson(memory, { versioned: true });
      },
    },

    recall_memory: recallMemory,

    search_memory: { ...recallMemory, description: `Alias for recall_memory. ${recallMemory.description}` },

    read_memory: {
      description: 'Read a specific memory by ID',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Memory ID'),
      },
      handler: async (args) => {
        const { memory } = await api.get(`/memories/${args.id}?mcp=true`);
        return mcpJson(memory, { versioned: true });
      },
    },

    update_memory: {
      description: 'Update an existing memory',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Memory ID'),
        title: z.string().optional(),
        content: z.string().optional(),
        expected_updated_at: MCP_EXPECTED_UPDATED_AT,
        tags: z.array(z.string()).optional(),
      },
      handler: async (args) => {
        const { id, ...data } = args;
        const { memory } = await api.put(`/memories/${id}`, data);
        return mcpJson(memory, { versioned: true });
      },
    },

    delete_memory: {
      description: 'Delete a memory by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Memory ID'),
      },
      handler: async (args) => {
        await api.delete(`/memories/${args.id}`);
        return mcpJson({ message: 'Memory deleted' });
      },
    },

    suggest_memory_tags: {
      description: 'Get a bounded list of existing memory tags for reuse. Use query for prefix matching and limit responses to avoid large payloads.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        query: z.string().optional().describe('Tag prefix to match'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID (defaults to the default project)'),
        limit: z.number().optional().describe('Maximum tags to return (default 50, max 100)'),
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

    search_knowledge: mcpSearchTool(api, '/search/knowledge', 'Search notes, memories, URLs, emails, crawled pages, and vault files. Use this first for retrieval. per_page defaults to 5 per collection. Read relevant records and refine weak results.'),

    chat: {
      description: 'AI chat with intent classification — search, create items, or get analysis. Maintains conversation context across calls.',
      annotations: BROAD_CHAT_ACTION,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        query: z.string().describe('User message, search query, or command (e.g. "create a note about X", "remember that Y", "find my notes about Z")'),
        conversation_id: z.string().optional().describe('Continue an existing conversation (optional)'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Scope search/actions to a project (optional)'),
      },
      handler: async (args) => {
        const res = await api.post('/chat', {
          query: args.query,
          conversation_id: args.conversation_id,
          project_id: args.project_id,
        });
        return mcpJson(res);
      },
    },
  };
}

import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpIndexedWrite, mcpJson } from './output.js';
import { MCP_READ_WINDOW_SCHEMA, MCP_EXPECTED_UPDATED_AT, MCP_RETRIEVAL_VERSION, deleteRecord, mcpListTool, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const FETCH_EXTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

/**
 * MCP tool definitions: URLs
 */
export function urlTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
  const bounded = retrievalVersion >= 3;
  const versioned = retrievalVersion >= 5;
  const writeQuery = bounded ? '?mcp=true' : '';
  return {
    save_url: {
      description: 'Save a URL — extracts content automatically. Set crawl_enabled to true for full-site crawling.',
      annotations: FETCH_EXTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        url: z.string(),
        title: z.string().optional().describe('Optional custom title'),
        description: z.string().optional().describe('Optional description'),
        tags: z.array(z.string()).optional().describe('Optional tags'),
        crawl_enabled: z.boolean().optional().describe('Enable full-site crawling'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
      },
      handler: async (args) => {
        const { project_id, ...rest } = args;
        const { url, duplicate } = await api.post(`/urls${writeQuery}`, { ...rest, project: project_id || defaultProjectId });
        return mcpIndexedWrite({ ...url, ...(typeof duplicate === 'boolean' ? { duplicate } : {}) }, { versioned });
      },
    },

    list_urls: mcpListTool(api, 'urls', 'List saved URLs, optionally filtered by project', mcpJson),

    search_urls: mcpSearchTool(api, '/urls/search', 'Search saved URLs. per_page defaults to 5.', 'urls', retrievalVersion),

    read_url: {
      description: bounded ? 'Read extracted text from a saved URL. Continue with next_offset while has_more is true.' : 'Read a saved URL by ID',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(bounded ? MCP_READ_WINDOW_SCHEMA : {}),
        ...(versioned ? { full_metadata: z.boolean().optional().describe('Read complete title, description and tags before editing. Text stays paginated.') } : {}),
      },
      handler: async ({ id, offset = 0, limit = 4000, full_metadata }) => {
        const window = bounded ? `&offset=${offset}&limit=${limit}` : '';
        const { url } = await api.get(`/urls/${id}?mcp=true${window}${full_metadata ? '&full_metadata=true' : ''}`);
        return mcpJson(url, { versioned });
      },
    },

    ...(retrievalVersion >= 1 ? {
      read_page: {
        description: 'Read text from a crawled page using its id and parent_url_id from search. Continue with next_offset while has_more is true.',
        annotations: READ_ONLY,
        outputSchema: MCP_JSON_OUTPUT_SCHEMA,
        inputSchema: {
          id: z.string().min(1).refine((value) => value !== '.' && value !== '..').describe('Crawled page ID from search'),
          parent_url_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Parent URL ID from search'),
          ...MCP_READ_WINDOW_SCHEMA,
        },
        handler: async ({ id, parent_url_id, offset = 0, limit = 4000 }) => {
          const { page } = await api.get(`/urls/${parent_url_id}/pages/${encodeURIComponent(id)}?offset=${offset}&limit=${limit}&mcp=true`);
          return mcpJson(page);
        },
      },
    } : {}),

    update_url: {
      description: 'Update at least one field on a saved URL',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        title: z.string().optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        crawl_enabled: z.boolean().optional(),
        ...(versioned ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
      },
      handler: async (args) => {
        const { id, ...data } = args;
        const guard = data.expected_updated_at ? '/guarded' : '';
        const { url } = await api.put(`/urls/${id}${guard}${writeQuery}`, data);
        return mcpIndexedWrite(url, { versioned });
      },
    },

    delete_url: {
      description: 'Delete a saved URL by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(retrievalVersion >= 5 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
      },
      handler: (args) => deleteRecord(api, 'urls', args, 'URL deleted'),
    },
  };
}

import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_READ_WINDOW_SCHEMA, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const FETCH_EXTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

/**
 * MCP tool definitions: URLs
 */
export function urlTools(api, defaultProjectId) {
  return {
    save_url: {
      description: 'Save a URL — extracts content automatically. Set crawl_enabled to true for full-site crawling.',
      annotations: FETCH_EXTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        url: z.string().describe('The URL to save'),
        title: z.string().optional().describe('Optional custom title'),
        description: z.string().optional().describe('Optional description'),
        tags: z.array(z.string()).optional().describe('Optional tags'),
        crawl_enabled: z.boolean().optional().describe('Enable full-site crawling'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID (defaults to the default project)'),
      },
      handler: async (args) => {
        const { project_id, ...rest } = args;
        const { url } = await api.post('/urls', { ...rest, project: project_id || defaultProjectId });
        return mcpJson(url);
      },
    },

    list_urls: {
      description: 'List saved URLs, optionally filtered by project',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID filter'),
        page: z.number().optional(),
        limit: z.number().optional(),
      },
      handler: async (args) => {
        const params = new URLSearchParams({ mcp: 'true' });
        if (args.project_id) params.set('project', args.project_id);
        if (args.page) params.set('page', args.page);
        if (args.limit) params.set('limit', args.limit);
        const { urls } = await api.get(`/urls?${params}`);
        return mcpJson(urls);
      },
    },

    search_urls: mcpSearchTool(api, '/urls/search', 'Search saved URLs. per_page defaults to 5. Read relevant records and refine weak results.', 'urls'),

    read_url: {
      description: 'Read a saved URL by ID',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('URL ID'),
      },
      handler: async (args) => {
        const { url } = await api.get(`/urls/${args.id}?mcp=true`);
        return mcpJson(url);
      },
    },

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

    update_url: {
      description: 'Update a saved URL',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('URL ID'),
        title: z.string().optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        crawl_enabled: z.boolean().optional(),
      },
      handler: async (args) => {
        const { id, ...data } = args;
        const { url } = await api.put(`/urls/${id}`, data);
        return mcpJson(url);
      },
    },

    delete_url: {
      description: 'Delete a saved URL by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('URL ID'),
      },
      handler: async (args) => {
        await api.delete(`/urls/${args.id}`);
        return mcpJson({ message: 'URL deleted' });
      },
    },
  };
}

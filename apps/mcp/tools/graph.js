import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_RETRIEVAL_VERSION } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * MCP tool definitions: Graph Links
 */
export function graphTools(api, retrievalVersion = MCP_RETRIEVAL_VERSION) {
    const bounded = retrievalVersion >= 3;
    const paginated = retrievalVersion >= 4;
    const pagingSchema = paginated ? {
        page: z.number().int().min(1).default(1).describe('Page number'),
        limit: z.number().int().min(1).max(100).default(50).describe('Links per page'),
    } : {};
    const fetchLinks = ({ item_id, page = 1, limit = 50 }) => api.get(`/links/${item_id}${paginated ? `?mcp=true&page=${page}&limit=${limit}` : ''}`);
    return {
        create_link: {
            description: 'Create a link between two items (notes, memories, URLs, or emails)',
            annotations: WRITE_INTERNAL,
            outputSchema: MCP_JSON_OUTPUT_SCHEMA,
            inputSchema: {
                source_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
                source_type: z.enum(['notes', 'memory', 'urls', 'emails']),
                target_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
                target_type: z.enum(['notes', 'memory', 'urls', 'emails']),
                label: z.string().optional(),
            },
            handler: async (args) => {
                const { link } = await api.post('/links', args);
                return mcpJson(link);
            },
        },

        get_links: {
            description: paginated ? 'Get one page of links for an item' : 'Get all links for a specific item',
            annotations: READ_ONLY,
            outputSchema: MCP_JSON_OUTPUT_SCHEMA,
            inputSchema: {
                item_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Item ID to get links for'),
                ...pagingSchema,
            },
            handler: async (args) => {
                const result = await fetchLinks(args);
                return mcpJson(paginated ? result : result.links);
            },
        },

        get_graph: {
            description: bounded ? 'Get up to 100 knowledge graph nodes and 200 edges, with metadata about partial results and truncation.' : 'Get up to 500 knowledge graph nodes and their edges, with metadata about partial results and truncation. Includes manual links, tag-based connections, and optional semantic similarity edges.',
            annotations: READ_ONLY,
            outputSchema: MCP_JSON_OUTPUT_SCHEMA,
            inputSchema: {
                project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Filter by project ID'),
                include_tags: z.boolean().optional().describe('Include tag-based edges (default: true)'),
                include_semantic: z.boolean().optional().describe('Include semantic similarity edges (default: false)'),
                semantic_threshold: z.number().optional().describe('Semantic similarity threshold 0-1 (default: 0.7)'),
                ...(bounded ? {
                    node_limit: z.number().int().min(1).max(100).default(100),
                    edge_limit: z.number().int().min(1).max(200).default(200),
                } : {}),
            },
            handler: async (args) => {
                const params = new URLSearchParams();
                if (bounded) {
                    params.set('mcp', 'true');
                    params.set('node_limit', args.node_limit ?? 100);
                    params.set('edge_limit', args.edge_limit ?? 200);
                }
                if (args.project_id) params.set('project_id', args.project_id);
                if (args.include_tags !== undefined) params.set('include_tags', args.include_tags);
                if (args.include_semantic !== undefined) params.set('include_semantic', args.include_semantic);
                if (args.semantic_threshold !== undefined) params.set('semantic_threshold', args.semantic_threshold);
                const data = await api.get(params.size ? `/graph?${params}` : '/graph');
                return mcpJson(data);
            },
        },

        traverse_graph: {
            description: paginated ? 'Get one page of direct links for an item, with optional IDs of the connected items on that page' : 'Get an item and all its direct connections in the knowledge graph',
            annotations: READ_ONLY,
            outputSchema: MCP_JSON_OUTPUT_SCHEMA,
            inputSchema: {
                item_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Starting item ID'),
                ...pagingSchema,
                ...(paginated ? { include_connected_ids: z.boolean().default(false) } : {}),
            },
            handler: async (args) => {
                const { links, page, limit, has_more } = await fetchLinks(args);
                const result = { item_id: args.item_id, links, ...(paginated ? { page, limit, has_more } : {}) };
                if (paginated && !args.include_connected_ids) return mcpJson(result);

                const connectedIds = new Set();
                for (const link of links) {
                    connectedIds.add(link.source_id.toString());
                    connectedIds.add(link.target_id.toString());
                }
                connectedIds.delete(args.item_id);
                return mcpJson({ ...result, connected_item_ids: [...connectedIds] });
            },
        },

        delete_link: {
            description: 'Delete a link between two items',
            annotations: OVERWRITE_INTERNAL,
            outputSchema: MCP_JSON_OUTPUT_SCHEMA,
            inputSchema: {
                link_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Link ID to delete'),
            },
            handler: async (args) => {
                await api.delete(`/links/${args.link_id}`);
                return mcpJson({ message: 'Link deleted' });
            },
        },
    };
}

import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_CURSOR_MAX_CHARS, MCP_SEARCH_FIELDS, slimSearchResults } from './search-results.js';

const DEFAULT_PER_PAGE = 5;
const excludedFields = Object.fromEntries(Object.keys(MCP_SEARCH_FIELDS).map((type) => [type, 'embedding']));
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export const MCP_EXPECTED_UPDATED_AT = z.iso.datetime().optional().describe('Pass updated_at from the latest read to reject edits to a newer version');

export const MCP_READ_WINDOW_SCHEMA = {
	offset: z.number().int().min(0).default(0).describe('Character offset; use next_offset from the previous read'),
	limit: z.number().int().min(1).max(20000).default(4000).describe('Maximum characters to return'),
};

export function mcpSearchTool(api, path, description, type) {
	const knowledge = type === undefined;
	return {
		description,
		annotations: readOnly,
		outputSchema: MCP_JSON_OUTPUT_SCHEMA,
		inputSchema: {
			query: z.string().describe('Search query'),
			project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit to search all projects'),
			tags: z.array(z.string()).optional().describe('Require all tags. Use query "" for tags only.'),
			page: z.number().int().min(1).optional().describe('Start at 1. Continue if has_more.'),
			per_page: z.number().int().min(1).max(100).default(DEFAULT_PER_PAGE).describe('Results per collection'),
			mode: z.enum(['semantic', 'keyword']).optional().describe('keyword skips embeddings'),
			...(knowledge ? {
				types: z.array(z.enum(Object.keys(MCP_SEARCH_FIELDS))).min(1).optional().describe('Limit search to these collections'),
				cursor: z.string().min(1).max(MCP_CURSOR_MAX_CHARS).optional().describe('Use next_cursor instead of page with the same query, filters, mode and limits'),
				max_results: z.number().int().min(1).max(100).optional().describe('Maximum total hits across collections for this page'),
			} : {}),
		},
		handler: async ({ query, project_id, tags, page, per_page = DEFAULT_PER_PAGE, mode, types, max_results, cursor }) => {
			const options = {
				mcp: true,
				include_fields: knowledge ? MCP_SEARCH_FIELDS : MCP_SEARCH_FIELDS[type],
				exclude_fields: knowledge ? excludedFields : 'embedding',
				...(knowledge ? {} : { perPage: per_page }),
			};
			const { results, next_cursor } = await api.post(path, { query, project_id, tags, page, per_page, mode, ...(knowledge ? { types, max_results, cursor } : {}), options });
			const data = slimSearchResults(results, { type, perPage: per_page });
			if (knowledge && next_cursor) data.next_cursor = next_cursor;
			return mcpJson(data);
		},
	};
}

import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_SEARCH_FIELDS, slimSearchResults } from './search-results.js';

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
			project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Filter to a specific project; omit to search across projects'),
			tags: z.array(z.string()).optional().describe('Exact required tags; a record may have additional tags. Multiple tags require all. Use query "" for tag-only retrieval.'),
			page: z.number().int().min(1).optional().describe('Page number; use has_more in the results to decide whether to continue'),
			per_page: z.number().int().min(1).max(100).default(DEFAULT_PER_PAGE).describe('Results per collection (default 5)'),
			mode: z.enum(['semantic', 'keyword']).optional().describe('Keyword mode finds literal matches without semantic search'),
			...(knowledge ? {
				types: z.array(z.enum(Object.keys(MCP_SEARCH_FIELDS))).min(1).optional().describe('Limit search to these collections'),
				max_results: z.number().int().min(1).max(100).optional().describe('Maximum total hits across collections for this page'),
			} : {}),
		},
		handler: async ({ query, project_id, tags, page, per_page = DEFAULT_PER_PAGE, mode, types, max_results }) => {
			const options = {
				mcp: true,
				include_fields: knowledge ? MCP_SEARCH_FIELDS : MCP_SEARCH_FIELDS[type],
				exclude_fields: knowledge ? excludedFields : 'embedding',
				...(knowledge ? {} : { perPage: per_page }),
			};
			const { results } = await api.post(path, { query, project_id, tags, page, per_page, mode, ...(knowledge ? { types, max_results } : {}), options });
			return mcpJson(slimSearchResults(results, { type, perPage: per_page }));
		},
	};
}

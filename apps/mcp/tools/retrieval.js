import { z } from 'zod';
import { READ_ONLY, MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_CURSOR_MAX_CHARS, MCP_SEARCH_FIELDS, slimSearchResults } from './search-results.js';

const DEFAULT_PER_PAGE = 5;
const excludedFields = Object.fromEntries(Object.keys(MCP_SEARCH_FIELDS).map((type) => [type, 'embedding']));

export { MCP_RETRIEVAL_VERSION } from './search-results.js';
// Persisted edit versions have millisecond precision. Never round a supplied guard.
export const RECORD_VERSION = z.iso.datetime().refine((value) => !value.includes('.') || /\.\d{1,3}Z$/.test(value), 'Use the updated_at timestamp from a read.');
export const MCP_EXPECTED_UPDATED_AT = RECORD_VERSION.optional().describe('Use updated_at to prevent stale edits or deletes');

export const MCP_CREATE_KEY = z.string().trim().min(1).max(128).regex(/^[^\p{C}]+$/u).optional().describe('Reuse the same key and input when retrying a create.');
export const MCP_OPTIONAL_WINDOW = {
	offset: z.number().int().min(0).optional().describe('Plain text offset in code points. Omit both fields for a full read.'),
	limit: z.number().int().min(1).max(20000).optional().describe('Maximum code points. Defaults to 4000 with offset.'),
};

export function textWindow({ offset, limit }) {
	return offset === undefined && limit === undefined ? '' : `&offset=${offset ?? 0}&limit=${limit ?? 4000}`;
}

// Separate endpoints prevent older servers from silently ignoring a precondition.
export async function deleteRecord(api, collection, { id, expected_updated_at }, message) {
	const guard = expected_updated_at ? `/guarded?expected_updated_at=${encodeURIComponent(expected_updated_at)}` : '';
	const result = await api.delete(`/${collection}/${id}${guard}`);
	return mcpJson({ message, sync_warning: result?.sync_warning });
}

export const MCP_READ_WINDOW_SCHEMA = {
	offset: MCP_OPTIONAL_WINDOW.offset.unwrap().default(0).describe('Code point offset. Continue with next_offset.'),
	limit: MCP_OPTIONAL_WINDOW.limit.unwrap().default(4000).describe('Maximum code points'),
};

export function mcpListTool(api, collection, description, format) {
	return {
		description,
		annotations: READ_ONLY,
		outputSchema: MCP_JSON_OUTPUT_SCHEMA,
		inputSchema: {
			project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional(),
			page: z.number().int().min(1).optional(),
			limit: z.number().int().min(1).max(100).optional(),
		},
		handler: async ({ project_id, page, limit }) => {
			const params = new URLSearchParams({ mcp: 'true' });
			if (project_id) params.set('project', project_id);
			if (page) params.set('page', page);
			if (limit) params.set('limit', limit);
			const result = await api.get(`/${collection}?${params}`);
			return format(result[collection]);
		},
	};
}

export function mcpSearchTool(api, path, description, type, retrievalVersion) {
	const knowledge = type === undefined;
	const passages = retrievalVersion >= 5 && (knowledge || type === 'notes' || type === 'memory');
	return {
		description,
		annotations: READ_ONLY,
		outputSchema: MCP_JSON_OUTPUT_SCHEMA,
		inputSchema: {
			query: z.string(),
			...(knowledge || retrievalVersion >= 1 ? { project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for all projects') } : {}),
			per_page: z.number().int().min(1).max(100).default(DEFAULT_PER_PAGE).describe('Results per collection'),
			...(retrievalVersion >= 1 ? {
				tags: z.array(z.string()).optional().describe('Require all. Use query "" for tags only.'),
				page: z.number().int().min(1).optional().describe('Follow has_more'),
				mode: z.enum(['semantic', 'keyword']).optional().describe('keyword skips embeddings'),
			} : {}),
			...(knowledge && retrievalVersion >= 1 ? {
				types: z.array(z.enum(Object.keys(MCP_SEARCH_FIELDS))).min(1).optional().describe('Select known source types before setting max_results'),
				max_results: z.number().int().min(1).max(100).optional().describe('Total hits per page after type filtering'),
			} : {}),
			...(knowledge && retrievalVersion >= 2 ? {
				cursor: z.string().min(1).max(MCP_CURSOR_MAX_CHARS).optional().describe('Pass next_cursor instead of page. Keep filters and limits.'),
			} : {}),
			...(passages ? { include_passages: z.boolean().optional().describe('Verify and include bounded source text for up to three note or memory hits.') } : {}),
		},
		handler: async ({ query, project_id, tags, page, per_page = DEFAULT_PER_PAGE, mode, types, max_results, cursor, include_passages }, extra) => {
			const options = {
				mcp: true,
				...(retrievalVersion === 0 ? {
					include_fields: knowledge ? MCP_SEARCH_FIELDS : MCP_SEARCH_FIELDS[type],
					exclude_fields: knowledge ? excludedFields : 'embedding',
					...(knowledge ? {} : { perPage: per_page }),
				} : {}),
			};
			const requestPassages = passages && (include_passages ?? extra?._meta?.['com.streamient/include_passages']) === true;
			const { results, next_cursor, mcp_retrieval_version } = await api.post(api.directSearch ? '/search/mcp' : path, { query, project_id, tags, page, per_page, mode, ...(requestPassages ? { include_passages: true } : {}), ...(knowledge ? { types, max_results, cursor } : {}), ...(api.directSearch ? { type } : { options }) });
			// Bare stateless calls skip discovery. A current knowledge response
			// can still identify which follow-up tools its API supports.
			let version = retrievalVersion || mcp_retrieval_version || 0;
			if (!version && knowledge && (results?.pages?.hits?.length || results?.vault_files?.hits?.length)) {
				// Older APIs omit the version. Only look it up for relevant hits.
				const features = await api.get('/features').catch(() => null);
				version = features?.mcp_retrieval_version || 0;
			}
			const data = slimSearchResults(results, { type, perPage: per_page, retrievalVersion: version });
			if (knowledge && retrievalVersion >= 2 && next_cursor) data.next_cursor = next_cursor;
			return mcpJson(data, { emailDates: version >= 5 && (knowledge || type === 'emails') });
		},
	};
}

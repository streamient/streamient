import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, compactEmailWrite, mcpIndexedWrite, mcpJson, writeResponseSchema } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, MCP_OPTIONAL_WINDOW, MCP_RETRIEVAL_VERSION, deleteRecord, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * MCP tool definitions: Emails
 */
export function emailTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
	const boundedThread = retrievalVersion >= 3;
	const attachmentOnly = retrievalVersion >= 4;
	const v5 = retrievalVersion >= 5;
	const emailOutput = v5 ? { emailDates: true } : undefined;
	return {
		ingest_email: {
			description: v5 ? 'Ingest a raw RFC822 email or parsed payload and return a compact receipt.' : 'Ingest an email into the knowledge base (raw RFC822 or parsed payload)',
			annotations: WRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
				raw_email: z.string().optional().describe('Raw RFC822 email content'),
				parsed_email: z.any().optional().describe('Pre-parsed mailparser-like JSON payload'),
				...(v5 ? writeResponseSchema : {}),
			},
			handler: async (args) => {
				const payload = {
					project: args.project_id || defaultProjectId,
				};
				if (args.raw_email) payload.raw_email = args.raw_email;
				if (args.parsed_email) payload.parsed_email = args.parsed_email;
				const compact = v5 && args.return_full !== true;
				const { email } = await api.post(compact ? '/emails?mcp=true&return_full=false' : '/emails', payload);
				return compact ? mcpIndexedWrite(compactEmailWrite(email), emailOutput) : mcpJson(email, emailOutput);
			},
		},

		read_email: {
			description: v5 ? 'Read an email. Supply offset or limit for a body text window. Attachment text has its own window.' : (retrievalVersion >= 2 ? 'Read an email and optional attachment text.' : 'Read an email by ID.'),
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
				...(retrievalVersion >= 2 ? {
					include_attachment_text: z.boolean().optional().describe('Include extracted text'),
					attachment_offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('Code point offset, default 0'),
					attachment_limit: z.number().int().min(1).max(20000).optional().describe('Code points, default 4000'),
				} : {}),
				...(attachmentOnly ? { attachment_only: z.boolean().optional().describe('Return only the attachment text window and IDs. Requires include_attachment_text: true.') } : {}),
				...(v5 ? MCP_OPTIONAL_WINDOW : {}),
			},
			handler: async (args) => {
				const params = new URLSearchParams({ mcp: 'true' });
				if (args.include_attachment_text !== undefined) params.set('include_attachment_text', args.include_attachment_text);
				if (args.attachment_offset !== undefined) params.set('attachment_offset', args.attachment_offset);
				if (args.attachment_limit !== undefined) params.set('attachment_limit', args.attachment_limit);
				if (attachmentOnly && args.attachment_only !== undefined) params.set('attachment_only', args.attachment_only);
				if (v5 && args.offset !== undefined) params.set('offset', args.offset);
				if (v5 && args.limit !== undefined) params.set('limit', args.limit);
				const { email } = await api.get(`/emails/${args.id}?${params}`);
				return mcpJson(email, emailOutput);
			},
		},

		list_emails: {
			description: v5 ? 'List the latest message for each email thread. Follow next_cursor or next_page with the same project and limit.' : 'List emails, optionally filtered by project',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional(),
				page: z.number().int().min(1).optional(),
				limit: z.number().int().min(1).max(100).optional(),
				...(v5 ? { cursor: z.uuid().optional().describe('Pass next_cursor instead of page. Keep project_id and limit.') } : {}),
			},
			handler: async (args) => {
				const params = new URLSearchParams({ mcp: 'true' });
				if (v5) {
					params.set('continuation', 'true');
					if (args.cursor) params.set('cursor', args.cursor);
				}
				if (args.project_id) params.set('project', args.project_id);
				if (args.page) params.set('page', args.page);
				if (args.limit) params.set('limit', args.limit);
				const result = await api.get(`/emails?${params}`);
				return mcpJson(v5 ? result : result.emails, emailOutput);
			},
		},

		search_emails: mcpSearchTool(api, '/emails/search', 'Search emails. per_page defaults to 5.', 'emails', retrievalVersion),

		get_email_thread: {
			description: boundedThread ? 'Get a page of message metadata for an email thread. Use read_email for the body.' : 'Get the message thread linked by message_id/references',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
				...(boundedThread ? {
					page: z.number().int().min(1).default(1).describe('Follow has_more'),
					limit: z.number().int().min(1).max(50).default(20),
				} : {}),
			},
			handler: async ({ id, page = 1, limit = 20 }) => {
				const query = boundedThread ? `?mcp=true&page=${page}&limit=${limit}${retrievalVersion >= 4 ? '&thread_snapshot=true' : ''}` : '';
				const { thread } = await api.get(`/emails/${id}/thread${query}`);
				return mcpJson(thread, emailOutput);
			},
		},

		delete_email: {
			description: 'Delete an email by ID',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
				...(v5 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
			},
			handler: async (args) => {
				if (v5) return deleteRecord(api, 'emails', args, 'Email deleted');
				await api.delete(`/emails/${args.id}`);
				return mcpJson({ message: 'Email deleted' });
			},
		},
	};
}

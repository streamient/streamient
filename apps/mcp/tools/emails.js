import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_RETRIEVAL_VERSION, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * MCP tool definitions: Emails
 */
export function emailTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
	const boundedThread = retrievalVersion >= 3;
	const attachmentOnly = retrievalVersion >= 4;
	return {
		ingest_email: {
			description: 'Ingest an email into the knowledge base (raw RFC822 or parsed payload)',
			annotations: WRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
				raw_email: z.string().optional().describe('Raw RFC822 email content'),
				parsed_email: z.any().optional().describe('Pre-parsed mailparser-like JSON payload'),
			},
			handler: async (args) => {
				const payload = {
					project: args.project_id || defaultProjectId,
				};
				if (args.raw_email) payload.raw_email = args.raw_email;
				if (args.parsed_email) payload.parsed_email = args.parsed_email;
				const { email } = await api.post('/emails', payload);
				return mcpJson(email);
			},
		},

		read_email: {
			description: retrievalVersion >= 2 ? 'Read an email and optional attachment text.' : 'Read an email by ID.',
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
			},
			handler: async (args) => {
				const params = new URLSearchParams({ mcp: 'true' });
				if (args.include_attachment_text !== undefined) params.set('include_attachment_text', args.include_attachment_text);
				if (args.attachment_offset !== undefined) params.set('attachment_offset', args.attachment_offset);
				if (args.attachment_limit !== undefined) params.set('attachment_limit', args.attachment_limit);
				if (attachmentOnly && args.attachment_only !== undefined) params.set('attachment_only', args.attachment_only);
				const { email } = await api.get(`/emails/${args.id}?${params}`);
				return mcpJson(email);
			},
		},

		list_emails: {
			description: 'List emails, optionally filtered by project',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional(),
				page: z.number().int().min(1).optional(),
				limit: z.number().int().min(1).max(100).optional(),
			},
			handler: async (args) => {
				const params = new URLSearchParams({ mcp: 'true' });
				if (args.project_id) params.set('project', args.project_id);
				if (args.page) params.set('page', args.page);
				if (args.limit) params.set('limit', args.limit);
				const { emails } = await api.get(`/emails?${params}`);
				return mcpJson(emails);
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
				return mcpJson(thread);
			},
		},

		delete_email: {
			description: 'Delete an email by ID',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
			},
			handler: async (args) => {
				await api.delete(`/emails/${args.id}`);
				return mcpJson({ message: 'Email deleted' });
			},
		},
	};
}

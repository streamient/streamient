import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * MCP tool definitions: Emails
 */
export function emailTools(api, defaultProjectId) {
	return {
		ingest_email: {
			description: 'Ingest an email into the knowledge base (raw RFC822 or parsed payload)',
			annotations: WRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID (defaults to the default project)'),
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
			description: 'Read an email by ID. Optionally page through extracted attachment text.',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Email ID'),
				include_attachment_text: z.boolean().optional().describe('Include a page of extracted attachment text (default: false)'),
				attachment_offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('Attachment text offset in Unicode code points (default: 0)'),
				attachment_limit: z.number().int().min(1).max(20000).optional().describe('Maximum attachment text code points (default: 4000)'),
			},
			handler: async (args) => {
				const params = new URLSearchParams({ mcp: 'true' });
				if (args.include_attachment_text !== undefined) params.set('include_attachment_text', args.include_attachment_text);
				if (args.attachment_offset !== undefined) params.set('attachment_offset', args.attachment_offset);
				if (args.attachment_limit !== undefined) params.set('attachment_limit', args.attachment_limit);
				const { email } = await api.get(`/emails/${args.id}?${params}`);
				return mcpJson(email);
			},
		},

		list_emails: {
			description: 'List emails, optionally filtered by project',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID filter'),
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

		search_emails: mcpSearchTool(api, '/emails/search', 'Search emails. per_page defaults to 5.', 'emails'),

		get_email_thread: {
			description: 'Get the message thread linked by message_id/references',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Email ID'),
			},
			handler: async (args) => {
				const { thread } = await api.get(`/emails/${args.id}/thread`);
				return mcpJson(thread);
			},
		},

		delete_email: {
			description: 'Delete an email by ID',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Email ID'),
			},
			handler: async (args) => {
				await api.delete(`/emails/${args.id}`);
				return mcpJson({ message: 'Email deleted' });
			},
		},
	};
}

import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_READ_WINDOW_SCHEMA } from './retrieval.js';

export function vaultFileTools(api) {
	return {
		read_vault_file: {
			description: 'Read extracted text from a vault file using its id from search. Continue with next_offset while has_more is true.',
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Vault file ID from search'),
				...MCP_READ_WINDOW_SCHEMA,
			},
			handler: async ({ id, offset = 0, limit = 4000 }) => {
				const { file } = await api.get(`/vault-files/${id}?offset=${offset}&limit=${limit}`);
				return mcpJson(file);
			},
		},
	};
}

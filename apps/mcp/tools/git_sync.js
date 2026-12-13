import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const REACHES_GIT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * MCP tool definitions: Git Sync
 */
export function gitSyncTools(api, defaultProjectId) {
	return {
		list_git_repos: {
			description: 'List git repos configured for a project',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
			},
			handler: async (args) => {
				const pid = z.string().regex(/^[a-f0-9]{24}$/).parse(args.project_id || defaultProjectId);
				const { repos } = await api.get(`/projects/${pid}/git-repos`);
				return mcpJson(repos);
			},
		},

		add_git_repo: {
			description: 'Add a git repository to sync with a project. Imports markdown files as notes/memories. Defaults to read-only (never writes back to the repo).',
			annotations: REACHES_GIT,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				repo_url: z.string().describe('HTTPS git repo URL'),
				name: z.string().optional().describe('Friendly label for this repo'),
				branch: z.string().optional().describe('Branch to sync (default: main)'),
				sync_mode: z.enum(['read_only', 'read_write']).optional().describe('read_only (default) imports only; read_write also exports notes/memories back to git'),
				auth_token: z.string().optional().describe('Personal access token for private repos'),
				notes_path: z.string().optional().describe('Directory in repo mapped to notes (default: notes)'),
				memories_path: z.string().optional().describe('Directory in repo mapped to memories (default: memories)'),
				sync_path: z.string().optional().describe('Subfolder within repo to sync (default: /)'),
				sync_interval: z.number().int().min(5).optional().describe('Sync interval in minutes (default: 10)'),
				commit_sync_enabled: z.boolean().optional().describe('Import git commits as memories (default: true)'),
				commit_history_days: z.number().int().min(1).optional().describe('Days of commit history to backfill on first sync (default: 90)'),
				project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
			},
			handler: async (args) => {
				const { project_id, ...rest } = args;
				const pid = z.string().regex(/^[a-f0-9]{24}$/).parse(project_id || defaultProjectId);
				const { repo } = await api.post(`/projects/${pid}/git-repos`, rest);
				return mcpJson(repo);
			},
		},

		update_git_repo: {
			description: 'Update settings of a configured git repo',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
				name: z.string().optional(),
				repo_url: z.string().optional(),
				branch: z.string().optional(),
				auth_token: z.string().optional(),
				enabled: z.boolean().optional(),
				sync_mode: z.enum(['read_only', 'read_write']).optional().describe('read_only imports only; read_write also exports notes/memories back to git'),
				notes_path: z.string().optional(),
				memories_path: z.string().optional(),
				sync_path: z.string().optional(),
				sync_interval: z.number().int().min(5).optional(),
				trash_on_delete: z.boolean().optional(),
				commit_sync_enabled: z.boolean().optional(),
				commit_history_days: z.number().int().min(1).optional(),
			},
			handler: async (args) => {
				const { id, ...rest } = args;
				const { repo } = await api.put(`/git-repos/${id}`, rest);
				return mcpJson(repo);
			},
		},

		remove_git_repo: {
			description: 'Remove a git repo configuration and its local working copy',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
			},
			handler: async (args) => {
				await api.delete(`/git-repos/${args.id}`);
				return mcpJson({ message: 'Git repo removed' });
			},
		},

		trigger_git_sync: {
			description: 'Start a background Git sync. It can overwrite or trash imported records and push changes in read/write mode. Follow up with git_sync_status.',
			annotations: { ...REACHES_GIT, destructiveHint: true },
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
			},
			handler: async (args) => {
				await api.post(`/git-repos/${args.id}/sync`, { background: true });
				return mcpJson({ message: 'Sync started. Use git_sync_status to check the result.', repo_id: args.id });
			},
		},

		git_sync_status: {
			description: 'Get the current sync status of a git repo',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
			},
			handler: async (args) => {
				const status = await api.get(`/git-repos/${args.id}/status`);
				return mcpJson(status);
			},
		},
	};
}

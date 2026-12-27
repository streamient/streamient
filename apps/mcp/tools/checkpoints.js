import { z } from 'zod';
import { CHECKPOINT_KEY, CHECKPOINT_PROJECT, CHECKPOINT_STAGES, CHECKPOINT_BYTE_LIMIT, CHECKPOINT_TEXT_FIELDS } from '../../../modules/task_checkpoint.js';
import { READ_ONLY, OVERWRITE_INTERNAL, MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { toolError } from '../lib/errors.js';

const project = z.string().regex(CHECKPOINT_PROJECT).describe('Explicit project ID from list_projects');
const taskKey = z.string().regex(CHECKPOINT_KEY).describe('Stable task key, reused across sessions');
const validReceipt = (row, projectId) => row?.project_id === projectId && CHECKPOINT_PROJECT.test(row.id ?? '') &&
	CHECKPOINT_KEY.test(row.task_key ?? '') && Number.isSafeInteger(row.version) && row.version > 0;
const invalidResponse = name => toolError(name, 'checkpoint_unverified', 'Checkpoint response could not be verified for the requested project and task.');

export function checkpointTools(api) {
	return {
		read_checkpoint: {
			description: 'Find current checkpoint candidates by a short task phrase or read one by its stable task key. Use one project at a time.',
			annotations: READ_ONLY,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: { project_id: project, task_key: taskKey.optional(), query: z.string().trim().min(1).max(128).optional() },
			handler: async ({ project_id, task_key, query }) => {
				const params = new URLSearchParams({ project_id, ...(task_key !== undefined ? { task_key } : {}), ...(query !== undefined ? { query } : {}) });
				const result = await api.get('/checkpoints?' + params);
				const verified = task_key !== undefined
					? result?.checkpoint === null || (validReceipt(result?.checkpoint, project_id) && result.checkpoint.task_key === task_key)
					: Array.isArray(result?.candidates) && result.candidates.every(row => validReceipt(row, project_id));
				return verified ? mcpJson(result) : invalidResponse('read_checkpoint');
			},
		},
		set_checkpoint: {
			description: 'Save an authorized, compact milestone, handoff, approval pause, or completion for one task. Use its last-read version or 0 for creation. Keep transcripts, secrets, and decision text out.',
			annotations: OVERWRITE_INTERNAL,
			outputSchema: MCP_JSON_OUTPUT_SCHEMA,
			inputSchema: {
				project_id: project,
				task_key: taskKey,
				expected_version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
				stage: z.enum(CHECKPOINT_STAGES),
				...Object.fromEntries(CHECKPOINT_TEXT_FIELDS.map(field => [field, z.string().max(field === 'title' ? 200 : CHECKPOINT_BYTE_LIMIT)])),
				references: z.array(z.string().max(320)).max(8).describe('Minimal safe pointers to commits, files or test evidence'),
				decision_keys: z.array(z.string().regex(CHECKPOINT_KEY)).max(8).describe('Keys of related decisions in this same project'),
			},
			handler: async ({ project_id, task_key, ...body }) => {
				const { receipt } = await api.put(`/checkpoints/${task_key}?project_id=${project_id}`, body);
				const verified = validReceipt(receipt, project_id) && receipt.task_key === task_key &&
					(receipt.version === body.expected_version + 1 || (receipt.deduplicated === true && receipt.version === body.expected_version));
				return verified ? mcpJson(receipt) : invalidResponse('set_checkpoint');
			},
		},
	};
}

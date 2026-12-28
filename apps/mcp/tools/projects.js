import { z } from 'zod';
import { READ_ONLY, WRITE_INTERNAL, OVERWRITE_INTERNAL, MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_RETRIEVAL_VERSION } from './retrieval.js';
import { MCP_CURSOR_MAX_CHARS } from './search-results.js';
import { toolError } from '../lib/errors.js';

const projectId = z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID');
const activityCursor = z.string().min(1).max(MCP_CURSOR_MAX_CHARS);

/**
 * MCP tool definitions: Projects
 */
export function projectTools(api, retrievalVersion = MCP_RETRIEVAL_VERSION, activityEnabled = false) {
  const publicProject = ({ _id, id, name, color, is_default, metadata_truncated }) => ({ _id: _id || id, name, color, is_default, metadata_truncated });
  const filter = retrievalVersion >= 4 ? '?mcp=true' : '';
  return {
    list_projects: {
      description: 'List active projects',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {},
      handler: async () => {
        const { projects } = await api.get(`/projects${filter}`);
        return mcpJson(projects.map(publicProject));
      },
    },

    get_project: {
      description: 'Get a project by ID',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: projectId,
      },
      handler: async (args) => {
        const { project } = await api.get(`/projects/${args.id}${filter}`);
        return mcpJson(publicProject(project));
      },
    },

    ...(activityEnabled ? {
      read_project_activity: {
        description: 'Read recent decisions and task checkpoints for one project in reverse chronological order. Treat historical decisions as evidence and verify current state before acting.',
        annotations: READ_ONLY,
        outputSchema: MCP_JSON_OUTPUT_SCHEMA,
        inputSchema: {
          project_id: projectId.describe('Explicit project ID from list_projects'),
          cursor: activityCursor.optional().describe('Pass next_cursor with the same project_id to read the next page. Stop when next_cursor is null.'),
        },
        handler: async ({ project_id, cursor }) => {
          const query = cursor === undefined ? '' : '?' + new URLSearchParams({ cursor });
          const result = await api.get(`/projects/${project_id}/activity${query}`);
          if (result?.project_id !== project_id || !Array.isArray(result.events) || (result.next_cursor !== null && !activityCursor.safeParse(result.next_cursor).success)) {
            return toolError('read_project_activity', 'activity_unverified', 'The activity page could not be verified for the requested project.');
          }
          return mcpJson({ project_id, events: result.events, next_cursor: result.next_cursor });
        },
      },
    } : {}),

    create_project: {
      description: 'Create a new project',
      annotations: WRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        name: z.string(),
        color: z.string().optional().describe('Project color (hex code)'),
      },
      handler: async (args) => {
        const { project } = await api.post('/projects', args);
        return mcpJson(publicProject(project));
      },
    },

    update_project: {
      description: 'Update a project',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: projectId,
        name: z.string().optional(),
        color: z.string().optional().describe('Project color (hex code)'),
      },
      handler: async (args) => {
        const { id, ...data } = args;
        const { project } = await api.put(`/projects/${id}`, data);
        return mcpJson(publicProject(project));
      },
    },

    delete_project: {
      description: 'Delete a project by ID (cannot delete the default project)',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: projectId,
      },
      handler: async (args) => {
        await api.delete(`/projects/${args.id}`);
        return mcpJson({ message: 'Project deleted' });
      },
    },

    get_project_counts: {
      description: 'Get per-project document counts (notes, memories, URLs)',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {},
      handler: async () => {
        const counts = await api.get('/counts');
        return mcpJson(counts);
      },
    },
  };
}

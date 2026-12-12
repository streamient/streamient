import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, mcpJson } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

function preferredNote(note) {
  const { content, text_content, markdown_content, ...metadata } = note;
  if (typeof markdown_content === 'string') return { ...metadata, markdown_content };
  return content === undefined && text_content === undefined ? metadata : { ...metadata, content: content ?? text_content };
}

/**
 * MCP tool definitions: Notes
 */
export function noteTools(api, defaultProjectId) {
  return {
    create_note: {
      description: 'Create a new note in a project',
      annotations: WRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        title: z.string().describe('Note title'),
        content: z.string().optional().describe('Note content (HTML)'),
        text_content: z.string().optional().describe('Plain text content for search'),
        tags: z.array(z.string()).optional().describe('Tags'),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID (defaults to the default project)'),
      },
      handler: async (args) => {
        const { project_id, ...rest } = args;
        const { note } = await api.post('/notes', { ...rest, project: project_id || defaultProjectId });
        return mcpJson(preferredNote(note), { versioned: true });
      },
    },

    read_note: {
      description: 'Read a note by ID, including original Markdown for Obsidian-synced notes by default. Preserve that Markdown and its frontmatter when editing.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Note ID'),
        include_markdown: z.boolean().default(true).describe('Include original Markdown for an Obsidian-synced note'),
      },
      handler: async (args) => {
        const { note } = await api.get(`/notes/${args.id}?mcp=true${args.include_markdown === false ? '' : '&include_markdown=true'}`);
        return mcpJson(preferredNote(note), { versioned: true });
      },
    },

    update_note: {
      description: 'Update a note. For Obsidian-synced content, read_note first and send the full markdown_content, preserving frontmatter; HTML content alone is rejected. Metadata-only updates remain supported.',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Note ID'),
        title: z.string().optional(),
        content: z.string().optional().describe('HTML content for notes not synced with Obsidian'),
        markdown_content: z.string().optional().describe('Full Markdown for an Obsidian-synced note, including preserved frontmatter. Put title/tag changes in frontmatter when editing Markdown.'),
        text_content: z.string().optional(),
        expected_updated_at: MCP_EXPECTED_UPDATED_AT,
        tags: z.array(z.string()).optional(),
      },
      handler: async (args) => {
        const { id, ...data } = args;
        const { note } = await api.put(`/notes/${id}`, data);
        return mcpJson(preferredNote(note), { versioned: true });
      },
    },

    delete_note: {
      description: 'Delete a note by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').describe('Note ID'),
      },
      handler: async (args) => {
        await api.delete(`/notes/${args.id}`);
        return mcpJson({ message: 'Note deleted' });
      },
    },

    list_notes: {
      description: 'List notes, optionally filtered by project',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Project ID filter'),
        page: z.number().optional(),
        limit: z.number().optional(),
      },
      handler: async (args) => {
        const params = new URLSearchParams({ mcp: 'true' });
        if (args.project_id) params.set('project', args.project_id);
        if (args.page) params.set('page', args.page);
        if (args.limit) params.set('limit', args.limit);
        const { notes } = await api.get(`/notes?${params}`);
        return mcpJson(notes.map(preferredNote), { versioned: true });
      },
    },

    search_notes: mcpSearchTool(api, '/notes/search', 'Search notes for specifications, decisions, documentation, and other structured write-ups. per_page defaults to 5. Read relevant records and refine weak results.', 'notes'),
  };
}

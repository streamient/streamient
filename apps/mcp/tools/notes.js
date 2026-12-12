import { z } from 'zod';
import { MCP_JSON_OUTPUT_SCHEMA, compactWrite, mcpIndexedWrite, mcpJson, writeResponseSchema } from './output.js';
import { MCP_EXPECTED_UPDATED_AT, MCP_CREATE_KEY, MCP_OPTIONAL_WINDOW, textWindow, MCP_RETRIEVAL_VERSION, deleteRecord, mcpSearchTool } from './retrieval.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

function preferredNote(note) {
  const { content, text_content, markdown_content, ...metadata } = note;
  if (typeof markdown_content === 'string') return { ...metadata, markdown_content };
  if (!content && text_content) return { ...metadata, text_content };
  return content === undefined ? metadata : { ...metadata, content };
}

/**
 * MCP tool definitions: Notes
 */
export function noteTools(api, defaultProjectId, retrievalVersion = MCP_RETRIEVAL_VERSION) {
  const compact = retrievalVersion >= 4;
  return {
    create_note: {
      description: 'Create a new note in a project',
      annotations: WRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        ...(compact ? writeResponseSchema : {}),
        ...(retrievalVersion >= 5 ? { idempotency_key: MCP_CREATE_KEY } : {}),
        title: z.string(),
        content: z.string().optional().describe('Note content (HTML)'),
        text_content: z.string().optional().describe('Plain text for notes without HTML. HTML supplies its own search text.'),
        tags: z.array(z.string()).optional(),
        project_id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID').optional().describe('Omit for default project'),
      },
      handler: async (args) => {
        const { project_id, return_full, ...rest } = args;
        const receipt = compact && !return_full;
        const { note } = await api.post(`/notes${rest.idempotency_key ? '/idempotent' : ''}${receipt ? '?mcp=compact' : ''}`, { ...rest, project: project_id || defaultProjectId });
        return mcpIndexedWrite(receipt ? compactWrite(note) : preferredNote(note), { versioned: true });
      },
    },

    read_note: {
      description: 'Read a note. Preserve linked Markdown and frontmatter on edit. If sync_warning appears, read again after export before editing Markdown.',
      annotations: READ_ONLY,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        ...(retrievalVersion >= 5 ? MCP_OPTIONAL_WINDOW : {}),
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        include_markdown: z.boolean().default(true).describe('Include original Markdown for an Obsidian-synced note'),
      },
      handler: async (args) => {
        const window = textWindow(args);
        const { note } = await api.get(`/notes/${args.id}?mcp=true${window || (args.include_markdown === false ? '' : '&include_markdown=true')}`);
        return mcpJson(window ? note : preferredNote(note), { versioned: true });
      },
    },

    update_note: {
      description: 'Change at least one field. Change HTML-backed notes with content. Use text_content alone for text-only notes. For linked notes, read_note first and send full markdown_content with frontmatter, or edit metadata alone. When sending markdown_content, omit the other update fields. expected_updated_at and return_full are allowed.',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(compact ? writeResponseSchema : {}),
        title: z.string().optional(),
        content: z.string().optional().describe('HTML content for notes not synced with Obsidian'),
        markdown_content: z.string().optional().describe('Full linked Markdown. Edit title and tags in frontmatter.'),
        text_content: z.string().optional(),
        ...(retrievalVersion >= 1 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
        tags: z.array(z.string()).optional(),
      },
      handler: async (args) => {
        const { id, return_full, ...data } = args;
        const receipt = compact && !return_full;
        const { note } = await api.put(`/notes/${id}${receipt ? '?mcp=compact' : ''}`, data);
        return mcpIndexedWrite(receipt ? compactWrite(note) : preferredNote(note), { versioned: true });
      },
    },

    delete_note: {
      description: 'Delete a note by ID',
      annotations: OVERWRITE_INTERNAL,
      outputSchema: MCP_JSON_OUTPUT_SCHEMA,
      inputSchema: {
        id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a 24-character lowercase hexadecimal ID'),
        ...(retrievalVersion >= 5 ? { expected_updated_at: MCP_EXPECTED_UPDATED_AT } : {}),
      },
      handler: (args) => deleteRecord(api, 'notes', args, 'Note deleted'),
    },

    list_notes: {
      description: 'List notes, optionally filtered by project',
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
        const { notes } = await api.get(`/notes?${params}`);
        return mcpJson(notes.map(preferredNote), { versioned: true });
      },
    },

    search_notes: mcpSearchTool(api, '/notes/search', 'Search notes for specs and documentation. per_page defaults to 5.', 'notes', retrievalVersion),
  };
}

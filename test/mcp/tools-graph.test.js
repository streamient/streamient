import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createMockApi } from './helpers/mock-api.js';
import { FIXTURES } from './helpers/fixtures.js';
import { graphTools } from '../../apps/mcp/tools/graph.js';

const LINK_FIXTURE = {
    _id: '507f1f77bcf86cd799439099',
    source_id: FIXTURES.note._id,
    source_type: 'notes',
    target_id: FIXTURES.memory._id,
    target_type: 'memory',
    label: 'related',
};

describe('MCP Tools — Graph', () => {
    let api, tools;

    beforeEach(() => {
        api = createMockApi({
            get: async (path) => {
                if (path.startsWith('/graph')) {
                    return {
                        nodes: [
                            { id: FIXTURES.note._id, name: 'Test Note', type: 'notes' },
                            { id: FIXTURES.memory._id, name: 'Test Memory', type: 'memory' },
                        ],
                        edges: [
                            { source: FIXTURES.note._id, target: FIXTURES.memory._id, type: 'manual', label: 'related' },
                        ],
                    };
                }
                if (path.startsWith('/links/')) {
                    return { links: [LINK_FIXTURE] };
                }
                return {};
            },
            post: async (_path, body) => ({ link: { ...LINK_FIXTURE, ...body } }),
            delete: async () => ({}),
        });
        tools = graphTools(api, 3);
    });

    // ── create_link ─────────────────────────────────────────────

    it('create_link — calls POST /links with args', async () => {
        const result = await tools.create_link.handler({
            source_id: FIXTURES.note._id,
            source_type: 'notes',
            target_id: FIXTURES.memory._id,
            target_type: 'memory',
            label: 'related',
        });
        assert.equal(api.lastCall.method, 'POST');
        assert.equal(api.lastCall.path, '/links');
        assert.equal(api.lastCall.body.source_type, 'notes');
        const parsed = result.structuredContent.data;
        assert.ok(parsed.source_id);
    });

    it('create_link — label is optional', async () => {
        const result = await tools.create_link.handler({
            source_id: FIXTURES.note._id,
            source_type: 'notes',
            target_id: FIXTURES.url._id,
            target_type: 'urls',
        });
        assert.equal(api.lastCall.body.label, undefined);
        const parsed = result.structuredContent.data;
        assert.ok(parsed.source_id);
    });

    // ── get_links ─────────────────────────────────────────────

    it('get_links — calls GET /links/:itemId', async () => {
        const result = await tools.get_links.handler({ item_id: FIXTURES.note._id });
        assert.equal(api.lastCall.method, 'GET');
        assert.ok(api.lastCall.path.includes(`/links/${FIXTURES.note._id}`));
        const parsed = result.structuredContent.data;
        assert.ok(Array.isArray(parsed));
        assert.equal(parsed.length, 1);
    });

    // ── get_graph ─────────────────────────────────────────────

    it('get_graph — calls GET /graph', async () => {
        const result = await tools.get_graph.handler({});
        assert.equal(api.lastCall.method, 'GET');
        assert.equal(api.lastCall.path, '/graph?mcp=true&node_limit=100&edge_limit=200');
        const parsed = result.structuredContent.data;
        assert.ok(Array.isArray(parsed.nodes));
        assert.ok(Array.isArray(parsed.edges));
    });

    it('get_graph — passes query params', async () => {
        await tools.get_graph.handler({
            project_id: FIXTURES.project._id,
            include_tags: false,
            include_semantic: true,
            semantic_threshold: 0.8,
            node_limit: 10,
            edge_limit: 15,
        });
        assert.ok(api.lastCall.path.includes('project_id='));
        assert.ok(api.lastCall.path.includes('include_tags=false'));
        assert.ok(api.lastCall.path.includes('include_semantic=true'));
        assert.ok(api.lastCall.path.includes('semantic_threshold=0.8'));
        assert.ok(api.lastCall.path.includes('node_limit=10&edge_limit=15'));
        assert.equal(tools.get_graph.inputSchema.node_limit.safeParse(101).success, false);
        assert.equal(tools.get_graph.inputSchema.edge_limit.safeParse(201).success, false);
    });

    // ── traverse_graph ────────────────────────────────────────

    it('traverse_graph — returns item links and connected IDs', async () => {
        const result = await tools.traverse_graph.handler({ item_id: FIXTURES.note._id });
        const parsed = result.structuredContent.data;
        assert.equal(parsed.item_id, FIXTURES.note._id);
        assert.ok(Array.isArray(parsed.links));
        assert.ok(Array.isArray(parsed.connected_item_ids));
    });

    it('v4 pages both link tools and includes connected IDs only on request', async () => {
        const result = { links: [LINK_FIXTURE], page: 2, limit: 1, has_more: true };
        const { _id, ...link } = LINK_FIXTURE;
        const expected = { ...result, links: [{ id: _id, ...link }] };
        const api = createMockApi({
            get: async (path) => {
                const params = new URLSearchParams(path.split('?')[1]);
                return { ...result, page: Number(params.get('page')), limit: Number(params.get('limit')) };
            },
        });
        const v4 = graphTools(api, 4);
        const args = { item_id: FIXTURES.note._id, page: 2, limit: 1 };
        const links = await v4.get_links.handler(args);
        assert.equal(api.lastCall.path, `/links/${args.item_id}?mcp=true&page=2&limit=1`);
        assert.deepEqual(links.structuredContent.data, expected);
        const traversed = await v4.traverse_graph.handler({ ...args, include_connected_ids: true });
        assert.deepEqual(traversed.structuredContent.data, { item_id: args.item_id, ...expected, connected_item_ids: [FIXTURES.memory._id] });
        const defaults = await v4.traverse_graph.handler({ item_id: args.item_id });
        assert.deepEqual(defaults.structuredContent.data, { item_id: args.item_id, ...expected, page: 1, limit: 50 });
        assert.equal(v4.get_links.inputSchema.limit.safeParse(101).success, false);
        assert.equal(v4.traverse_graph.inputSchema.page.safeParse(0).success, false);
        assert.equal(v4.traverse_graph.inputSchema.include_connected_ids.parse(undefined), false);
        assert.equal(tools.get_links.inputSchema.page, undefined);
        assert.equal(tools.traverse_graph.inputSchema.include_connected_ids, undefined);
    });

    // ── delete_link ───────────────────────────────────────────

    it('delete_link — calls DELETE /links/:id', async () => {
        const result = await tools.delete_link.handler({ link_id: LINK_FIXTURE._id });
        assert.equal(api.lastCall.method, 'DELETE');
        assert.ok(api.lastCall.path.includes(`/links/${LINK_FIXTURE._id}`));
        const parsed = result.structuredContent.data;
        assert.equal(parsed.message, 'Link deleted');
        assert.equal(result.structuredContent.data.message, 'Link deleted');
    });
});

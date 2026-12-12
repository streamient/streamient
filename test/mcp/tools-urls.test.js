import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createMockApi } from './helpers/mock-api.js';
import { FIXTURES } from './helpers/fixtures.js';
import { urlTools } from '../../apps/mcp/tools/urls.js';

describe('MCP Tools — URLs', () => {
    let api, tools;

    beforeEach(() => {
        api = createMockApi({
            get: async (path) => {
                if (path.startsWith('/urls?')) return { urls: [FIXTURES.url] };
                return { url: { ...FIXTURES.url, text_content: '😀x', offset: 0, next_offset: 2, has_more: true, total_chars: 4 } };
            },
            post: async (path, body) => {
                if (path === '/urls/search') return { results: [FIXTURES.url] };
                return { url: { ...FIXTURES.url, ...body, is_indexed: true }, duplicate: true };
            },
            put: async (_path, body) => ({ url: { ...FIXTURES.url, ...body, is_indexed: false } }),
            delete: async () => ({}),
        });
        tools = urlTools(api, FIXTURES.project._id);
    });

    it('save_url — requests compact metadata and preserves the duplicate outcome', async () => {
        const result = await tools.save_url.handler({
            url: 'https://example.com',
            project_id: FIXTURES.project._id,
        });
        assert.equal(api.lastCall.method, 'POST');
        assert.equal(api.lastCall.path, '/urls?mcp=true');
        assert.equal(api.lastCall.body.url, 'https://example.com');
        const parsed = result.structuredContent.data;
        assert.ok(parsed.url);
        assert.equal(parsed.duplicate, true);
        assert.equal(parsed.search_pending, false);
        assert.equal(parsed.is_indexed, undefined);
        assert.equal(parsed.text_content, undefined);
    });

    it('save_url — passes optional fields', async () => {
        await tools.save_url.handler({
            url: 'https://docs.example.com',
            title: 'Docs',
            description: 'Documentation site',
            tags: ['reference'],
            crawl_enabled: true,
            project_id: FIXTURES.project._id,
        });
        assert.equal(api.lastCall.body.title, 'Docs');
        assert.deepEqual(api.lastCall.body.tags, ['reference']);
        assert.equal(api.lastCall.body.crawl_enabled, true);
    });

    it('save_url — defaults to default project when no project_id', async () => {
        await tools.save_url.handler({ url: 'https://test.com' });
        assert.equal(api.lastCall.body.project, FIXTURES.project._id);
    });

    it('list_urls — calls GET /urls with query params', async () => {
        const result = await tools.list_urls.handler({
            project_id: FIXTURES.project._id,
            page: 1,
            limit: 5,
        });
        assert.equal(api.lastCall.method, 'GET');
        assert.ok(api.lastCall.path.includes('project='));
        const parsed = result.structuredContent.data;
        assert.ok(Array.isArray(parsed));
    });

    it('list_urls — works with no params', async () => {
        await tools.list_urls.handler({});
        assert.equal(api.lastCall.method, 'GET');
    });

    it('search_urls — calls POST /urls/search', async () => {
        const result = await tools.search_urls.handler({ query: 'example' });
        assert.equal(api.lastCall.method, 'POST');
        assert.equal(api.lastCall.path, '/urls/search');
        assert.equal(api.lastCall.body.per_page, 5);
        const parsed = result.structuredContent.data;
        assert.ok(Array.isArray(parsed));
    });

    it('search_urls — passes optional per_page with MCP output', async () => {
        await tools.search_urls.handler({ query: 'example', per_page: 3 });
        assert.equal(api.lastCall.body.per_page, 3);
        assert.deepEqual(api.lastCall.body.options, { mcp: true });
    });

    it('read_url — calls GET /urls/:id', async () => {
        const result = await tools.read_url.handler({ id: FIXTURES.url._id });
        assert.equal(api.lastCall.method, 'GET');
        assert.equal(api.lastCall.path, `/urls/${FIXTURES.url._id}?mcp=true&offset=0&limit=4000`);
        const parsed = result.structuredContent.data;
        assert.equal(parsed.id, FIXTURES.url._id);
        assert.equal(parsed.host_id, undefined);
        assert.equal(parsed.text_content, '😀x');
        assert.equal(parsed.next_offset, 2);
        await tools.read_url.handler({ id: FIXTURES.url._id, offset: parsed.next_offset, limit: 2 });
        assert.equal(api.lastCall.path, `/urls/${FIXTURES.url._id}?mcp=true&offset=2&limit=2`);
    });

    it('update_url — calls PUT /urls/:id, excludes id from body', async () => {
        const result = await tools.update_url.handler({
            id: FIXTURES.url._id,
            title: 'Updated Title',
            tags: ['updated'],
            crawl_enabled: true,
        });
        assert.equal(api.lastCall.method, 'PUT');
        assert.equal(api.lastCall.path, `/urls/${FIXTURES.url._id}?mcp=true`);
        assert.equal(api.lastCall.body.title, 'Updated Title');
        assert.deepEqual(api.lastCall.body.tags, ['updated']);
        assert.equal(api.lastCall.body.id, undefined);
        const parsed = result.structuredContent.data;
        assert.equal(parsed.title, 'Updated Title');
        assert.equal(parsed.search_pending, true);
        assert.equal(parsed.duplicate, undefined);
    });

    it('delete_url — calls DELETE /urls/:id', async () => {
        const result = await tools.delete_url.handler({ id: FIXTURES.url._id });
        assert.equal(api.lastCall.method, 'DELETE');
        assert.ok(api.lastCall.path.includes(FIXTURES.url._id));
        const parsed = result.structuredContent.data;
        assert.equal(parsed.message, 'URL deleted');
        assert.equal(result.structuredContent.data.message, 'URL deleted');
    });
});

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createMockApi } from './helpers/mock-api.js';
import { FIXTURES } from './helpers/fixtures.js';
import { projectTools } from '../../apps/mcp/tools/projects.js';

describe('MCP Tools — Projects', () => {
    let api, tools;

    beforeEach(() => {
        api = createMockApi({
            get: async (path) => {
                if (path === '/projects' || path === '/projects?mcp=true') return { projects: [FIXTURES.project] };
                return { project: FIXTURES.project };
            },
        });
        tools = projectTools(api, 3);
    });

    it('list_projects — calls GET /projects', async () => {
        const result = await tools.list_projects.handler({});
        assert.equal(api.lastCall.method, 'GET');
        assert.equal(api.lastCall.path, '/projects');
        const parsed = result.structuredContent.data;
        assert.ok(Array.isArray(parsed));
        assert.equal(parsed[0].name, 'Test Project');
    });

    it('get_project — calls GET /projects/:id', async () => {
        const result = await tools.get_project.handler({ id: FIXTURES.project._id });
        assert.equal(api.lastCall.method, 'GET');
        assert.ok(api.lastCall.path.includes(FIXTURES.project._id));
        const parsed = result.structuredContent.data;
        assert.equal(parsed.id, FIXTURES.project._id);
        assert.equal(parsed.host_id, undefined);
    });

    it('v4 requests the active, public project view', async () => {
        const v4 = projectTools(api, 4);
        const listed = await v4.list_projects.handler({});
        assert.equal(api.lastCall.path, '/projects?mcp=true');
        const { _id, name, color, is_default } = FIXTURES.project;
        assert.deepEqual(listed.structuredContent.data, [{ id: _id, name, color, is_default }]);
        await v4.get_project.handler({ id: FIXTURES.project._id });
        assert.equal(api.lastCall.path, `/projects/${FIXTURES.project._id}?mcp=true`);
    });

    it('project writes return only public fields', async () => {
        const save = async () => ({ project: { ...FIXTURES.project, active_work: { lease: true }, deletion: { token: 'private' } } });
        const v4 = projectTools({ post: save, put: save }, 4);
        const { _id, name, color, is_default } = FIXTURES.project;
        for (const tool of [v4.create_project, v4.update_project]) {
            const result = await tool.handler({ id: _id, name });
            assert.deepEqual(result.structuredContent.data, { id: _id, name, color, is_default });
        }
    });

    it('delete_project — calls DELETE /projects/:id', async () => {
        const result = await tools.delete_project.handler({ id: FIXTURES.project._id });
        assert.equal(api.lastCall.method, 'DELETE');
        assert.equal(api.lastCall.path, `/projects/${FIXTURES.project._id}`);
        const parsed = result.structuredContent.data;
        assert.equal(parsed.message, 'Project deleted');
        assert.equal(result.structuredContent.data.message, 'Project deleted');
    });
});

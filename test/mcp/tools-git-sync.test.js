import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createMockApi } from './helpers/mock-api.js';
import { FIXTURES } from './helpers/fixtures.js';
import { gitSyncTools } from '../../apps/mcp/tools/git_sync.js';

describe('MCP Tools — Git Sync', () => {
	let api, tools;
	const repo = {
		_id: 'repo-1',
		repo_url: 'https://github.com/example/repo.git',
		branch: 'main',
		commit_sync_enabled: true,
		commit_history_days: 90,
	};

	beforeEach(() => {
		api = createMockApi({
			get: async (path) => {
				if (path.endsWith('/status')) {
					return {
						status: 'success',
						last_synced_at: '2026-05-08T00:00:00.000Z',
						last_commit_synced_at: '2026-05-08T00:00:00.000Z',
						last_commit_sha: 'abc123',
						summary: { imported_files: 1, exported_files: 2, imported_commits: 3, conflicts: 0, skipped: 1 },
						runs: [],
					};
				}
				return { repos: [repo], repo };
			},
			post: async (path, body) => path.endsWith('/sync') ? { message: 'Sync started', summary: { imported_commits: 0 } } : { repo: { ...repo, ...body } },
			put: async (_path, body) => ({ repo: { ...repo, ...body } }),
			delete: async () => ({}),
		});
		tools = gitSyncTools(api, FIXTURES.project._id);
	});

	for (const name of ['add_git_repo', 'update_git_repo']) it(name + ' enforces integer schedule minima', () => {
		for (const [field, min] of [['sync_interval', 5], ['commit_history_days', 1]]) {
			const input = tools[name].inputSchema[field];
			for (const value of [min - 1, min + 0.1, String(min), null]) assert.equal(input.safeParse(value).success, false);
			assert.equal(input.safeParse(min).success, true);
			assert.equal(input.safeParse(undefined).success, true);
		}
	});

	it('add_git_repo passes commit sync options', async () => {
		await tools.add_git_repo.handler({
			repo_url: repo.repo_url,
			commit_sync_enabled: false,
			commit_history_days: 30,
		});

		assert.equal(api.lastCall.method, 'POST');
		assert.equal(api.lastCall.path, `/projects/${FIXTURES.project._id}/git-repos`);
		assert.equal(api.lastCall.body.commit_sync_enabled, false);
		assert.equal(api.lastCall.body.commit_history_days, 30);
	});

	it('update_git_repo passes commit sync options', async () => {
		await tools.update_git_repo.handler({
			id: repo._id,
			commit_sync_enabled: true,
			commit_history_days: 120,
		});

		assert.equal(api.lastCall.method, 'PUT');
		assert.equal(api.lastCall.path, `/git-repos/${repo._id}`);
		assert.equal(api.lastCall.body.commit_sync_enabled, true);
		assert.equal(api.lastCall.body.commit_history_days, 120);
	});

	it('add_git_repo passes sync_mode through', async () => {
		await tools.add_git_repo.handler({ repo_url: repo.repo_url, sync_mode: 'read_write' });
		assert.equal(api.lastCall.method, 'POST');
		assert.equal(api.lastCall.body.sync_mode, 'read_write');
	});

	it('update_git_repo passes sync_mode through', async () => {
		await tools.update_git_repo.handler({ id: repo._id, sync_mode: 'read_only' });
		assert.equal(api.lastCall.method, 'PUT');
		assert.equal(api.lastCall.body.sync_mode, 'read_only');
	});

	it('git_sync_status returns rich status fields', async () => {
		const result = await tools.git_sync_status.handler({ id: repo._id });
		const parsed = result.structuredContent.data;

		assert.equal(api.lastCall.path, `/git-repos/${repo._id}/status`);
		assert.equal(parsed.summary.imported_commits, 3);
		assert.equal(parsed.last_commit_sha, 'abc123');
	});

	it('remove_git_repo calls DELETE /git-repos/:id', async () => {
		const result = await tools.remove_git_repo.handler({ id: repo._id });
		const parsed = result.structuredContent.data;

		assert.equal(api.lastCall.method, 'DELETE');
		assert.equal(api.lastCall.path, `/git-repos/${repo._id}`);
		assert.equal(parsed.message, 'Git repo removed');
		assert.equal(result.structuredContent.data.message, 'Git repo removed');
	});

	it('trigger_git_sync signals destructive background work and directs callers to status', async () => {
		const result = await tools.trigger_git_sync.handler({ id: repo._id });
		const parsed = result.structuredContent.data;

		assert.equal(api.lastCall.method, 'POST');
		assert.equal(api.lastCall.path, `/git-repos/${repo._id}/sync`);
		assert.deepEqual(api.lastCall.body, { background: true });
		assert.deepEqual(tools.trigger_git_sync.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true });
		assert.deepEqual(parsed, { message: 'Sync started. Use git_sync_status to check the result.', repo_id: repo._id });
	});
});

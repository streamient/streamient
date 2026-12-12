import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMcpToolCatalog } from '../../apps/mcp/tools/catalog.js';
import { applyPublicAppToolProfile, PUBLIC_APP_ALLOWED_TOOLS } from '../../apps/mcp/tools/profile.js';
import { createMockApi } from './helpers/mock-api.js';
import { FIXTURES } from './helpers/fixtures.js';

describe('MCP public app tool profile', () => {
	function buildTools() {
		const api = createMockApi();
		const defaultProjectId = FIXTURES.project._id;
		return createMcpToolCatalog(api, { defaultProjectId });
	}

	it('exposes exactly the strict public app allowlist', () => {
		const tools = buildTools();
		const profiledTools = applyPublicAppToolProfile(tools);
		const names = Object.keys(profiledTools).sort();
		const expectedNames = [...PUBLIC_APP_ALLOWED_TOOLS].sort();

		assert.equal(Object.keys(tools).length, 46);
		assert.deepEqual(names, expectedNames);
	});

	it('excludes third-party content and integration tools from the public app profile', () => {
		const profiledTools = applyPublicAppToolProfile(buildTools());
		for (const name of [
			'search_knowledge',
			'save_url',
			'list_urls',
			'search_urls',
			'read_url',
			'read_page',
			'read_vault_file',
			'ingest_email',
			'read_email',
			'list_emails',
			'search_emails',
			'get_email_thread',
			'create_link',
			'get_links',
			'get_graph',
			'traverse_graph',
			'list_git_repos',
			'add_git_repo',
			'git_sync_status',
			'chat',
		]) {
			assert.equal(profiledTools[name], undefined, `unexpected app tool: ${name}`);
		}
	});

	it('does not expose open-world tools or third-party ingestion inputs', () => {
		const forbiddenInputs = new Set(['url', 'crawl_enabled', 'raw_email', 'parsed_email', 'repo_url', 'auth_token']);
		const profiledTools = applyPublicAppToolProfile(buildTools());

		for (const [name, tool] of Object.entries(profiledTools)) {
			assert.equal(tool.annotations?.openWorldHint, false, `${name} is open-world`);
			for (const field of Object.keys(tool.inputSchema || {})) {
				assert.equal(forbiddenInputs.has(field), false, `${name} exposes forbidden input ${field}`);
			}
		}
	});
});

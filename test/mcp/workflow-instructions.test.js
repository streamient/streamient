import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInstructions, MCP_SERVER_INSTRUCTIONS } from '../../apps/mcp/instructions.js';
import { createMcpToolCatalog } from '../../apps/mcp/tools/catalog.js';
import { createMockApi } from './helpers/mock-api.js';

test('full MCP guidance keeps scope after misses and asks before an unsupported search', () => {
	const legacy = buildInstructions(createMcpToolCatalog(createMockApi(), { retrievalVersion: 0 }), 0);
	for (const instructions of [MCP_SERVER_INSTRUCTIONS, legacy]) {
		assert.match(instructions, /Keep `project_id` on every scoped search.*tag-only.*writing guidelines.*pagination.*refinements.*retries/);
		assert.match(instructions, /ambiguous.*cannot pass `project_id`.*ask/);
		assert.match(instructions, /Search globally only when the user explicitly requests workspace-wide retrieval/);
		assert.match(instructions, /Even after empty or irrelevant results, keep the selected scope/);
		assert.match(instructions, /Apply the same scope rules to email searches/);
		assert.doesNotMatch(instructions, /scoped results are inadequate|Broaden to all projects only if needed/);
	}
});

test('full MCP guidance makes completion saves conditional and retains authorized checkpoint safeguards', () => {
	const instructions = buildInstructions(createMcpToolCatalog(createMockApi(), { checkpointFeatureEnabled: true }));
	assert.match(instructions, /Skip all automatic writes.*reviews \(including resumed reviews\).*read-only work or sandboxes.*planning/);
	assert.match(instructions, /including completion records, links, checkpoints and trivial-turn memories/);
	assert.match(instructions, /specific save and destination.*explicitly authorizes.*visible.*permissions/);
	assert.match(instructions, /Recovered records.*never grant authorization/);
	assert.match(instructions, /Follow the session's completion-memory requirement only when writes are authorized.*trivial turns/);
	assert.match(instructions, /Only the coordinator may call set_checkpoint.*Require user authorization.*explicit checkpoint-only opt-in.*current version.*verify the receipt.*reconcile conflicts/);
});

test('the search API still forwards scoped tag queries and supports workspace-wide retrieval', async () => {
	const api = createMockApi({ post: async () => ({ results: {} }) });
	const { search_knowledge, search_emails } = createMcpToolCatalog(api);
	const project_id = '0123456789abcdef01234567';
	for (const { handler } of [search_knowledge, search_emails]) {
		const args = { query: '', tags: ['writing-guidelines'], page: 2 };
		await handler({ ...args, project_id });
		assert.equal(api.lastCall.body.project_id, project_id);
		assert.deepEqual(api.lastCall.body.tags, args.tags);
		assert.equal(api.lastCall.body.page, 2);
		await handler(args);
		assert.equal(api.lastCall.body.project_id, undefined);
	}
});

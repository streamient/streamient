import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CliApplication } from '../lib/application.js';
import { EXIT_CODES } from '../lib/errors.js';

class CaptureStream {
	constructor() {
		this.value = '';
	}

	write(chunk) {
		this.value += chunk;
	}
}

class FakeClient {
	constructor(tools, result = { structuredContent: { data: { ok: true } }, content: [] }) {
		this.tools = tools;
		this.result = result;
		this.calls = [];
	}

	async listTools() {
		return this.tools;
	}

	async callTool(name, args) {
		this.calls.push({ name, args });
		return this.result;
	}

	serverDetails() {
		return { version: { name: 'streamient-test', version: '1.0.0' } };
	}

	async close() {}
}

const searchTool = { name: 'search_knowledge', title: 'Search knowledge', description: 'Search all knowledge', annotations: { destructiveHint: false }, inputSchema: { type: 'object', properties: { query: { type: 'string' }, per_page: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['query'] } };
const deleteTool = { name: 'delete_note', title: 'Delete note', description: 'Delete a note', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
const addGitTool = { name: 'add_git_repo', title: 'Add Git repository', description: 'Add a Git repository', annotations: { destructiveHint: false, openWorldHint: true }, inputSchema: { type: 'object', properties: { repo_url: { type: 'string' } }, required: ['repo_url'] } };

function harness({ tools = [searchTool], result, env = { STREAMIENT_CLI_ACCESS_TOKEN: 'secret-token' } } = {}) {
	const stdout = new CaptureStream();
	const stderr = new CaptureStream();
	const client = new FakeClient(tools, result);
	const application = new CliApplication({ version: '0.1.0', env, stdout, stderr, clientFactory: () => client });
	return { application, client, stdout, stderr };
}

describe('Streamient CLI application', () => {
	it('runs a friendly command and prints unwrapped compact JSON', async () => {
		const { application, client, stdout } = harness();
		assert.equal(await application.run(['knowledge', 'search', 'release decision', '--per-page', '3']), EXIT_CODES.SUCCESS);
		assert.deepEqual(client.calls, [{ name: 'search_knowledge', args: { query: 'release decision', per_page: 3 } }]);
		assert.equal(stdout.value, '{"ok":true}\n');
	});

	it('passes an explicitly empty query through for tag-only searches', async () => {
		const { application, client } = harness();
		assert.equal(await application.run(['knowledge', 'search', '', '--tags', 'release']), EXIT_CODES.SUCCESS);
		assert.equal(await application.run(['tools', 'call', 'search_knowledge', '--query=', '--tags', 'release']), EXIT_CODES.SUCCESS);
		assert.equal(await application.run(['tools', 'call', 'search_knowledge', '--input', '{"query":"","tags":["release"]}']), EXIT_CODES.SUCCESS);
		assert.deepEqual(client.calls, Array.from({ length: 3 }, () => ({ name: 'search_knowledge', args: { query: '', tags: ['release'] } })));
	});

	it('rejects explicit flag omissions before invoking the tool', async () => {
		const tool = { name: 'create_note', inputSchema: { type: 'object', properties: { title: { type: 'string' }, limit: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } } } };
		for (const flag of ['--title', '--limit', '--tags', '--no-title', '--input', '--project-id=', '--project-id=  ', '--server=']) {
			const { application, client, stderr } = harness({ tools: [tool] });
			assert.equal(await application.run(['notes', 'create', flag, '--table']), EXIT_CODES.USAGE);
			assert.equal(client.calls.length, 0);
			assert.match(stderr.value, /MISSING_OPTION_VALUE/);
		}
	});

	it('calls optional project activity through the generic command', async () => {
		const name = 'read_project_activity';
		const tool = { name, annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, cursor: { type: 'string' } }, required: ['project_id'] } };
		const project_id = '507f1f77bcf86cd799439011';
		const cursor = 'opaque+cursor';
		const data = { project_id, events: [{ id: 'checkpoint-1', type: 'checkpoint' }], next_cursor: null };
		const { application, client, stdout } = harness({ tools: [tool], result: { structuredContent: { data } } });
		assert.equal(await application.run(['tools', 'call', name, '--project-id', project_id, '--cursor', cursor]), EXIT_CODES.SUCCESS);
		assert.deepEqual(client.calls, [{ name, args: { project_id, cursor } }]);
		assert.deepEqual(JSON.parse(stdout.value), data);
	});

	it('prints the complete search cursor below the table', async () => {
		const cursor = 'opaque_'.repeat(20) + 'ab';
		const data = { notes: { hits: [] }, next_cursor: cursor };
		const { application, stdout } = harness({ result: { structuredContent: { data } } });
		assert.equal(await application.run(['knowledge', 'search', 'records', '--table']), EXIT_CODES.SUCCESS);
		assert.match(stdout.value, /^\(no results\)/);
		assert.equal(stdout.value.trimEnd().split('\n').at(-1), `next_cursor: ${cursor}`);
	});

	it('renders v5 email rows in tables with cursor or numeric continuation', async () => {
		const tool = { name: 'list_emails', inputSchema: { type: 'object', properties: {} } };
		const emails = [{ id: 'email-1', subject: 'First thread' }, { id: 'email-2', subject: 'Second thread' }];
		for (const continuation of [{ next_cursor: 'cursor-value', next_page: null }, { next_cursor: null, next_page: 3 }]) {
			const data = { emails, has_more: true, ...continuation };
			const { application, stdout } = harness({ tools: [tool], result: { structuredContent: { data } } });
			assert.equal(await application.run(['emails', 'list', '--table']), EXIT_CODES.SUCCESS);
			assert.match(stdout.value, /^id\s+subject/);
			assert.match(stdout.value, /email-1\s+First thread/);
			assert.match(stdout.value, /email-2\s+Second thread/);
			assert.match(stdout.value, /has_more: true/);
			assert.match(stdout.value, continuation.next_cursor ? /next_cursor: cursor-value/ : /next_page: 3/);
			assert.doesNotMatch(stdout.value, /\[\{|: null/);
			stdout.value = '';
			assert.equal(await application.run(['emails', 'list']), EXIT_CODES.SUCCESS);
			assert.deepEqual(JSON.parse(stdout.value), data);
		}
		const { application, stdout } = harness({ tools: [tool], result: { structuredContent: { data: { emails: [], has_more: false, next_cursor: null, next_page: null } } } });
		assert.equal(await application.run(['tools', 'call', 'list_emails', '--table']), EXIT_CODES.SUCCESS);
		assert.equal(stdout.value, '(no results)\n\nhas_more: false\n');
	});

	it('requires explicit confirmation for destructive live tools', async () => {
		const { application, client, stderr } = harness({ tools: [deleteTool] });
		assert.equal(await application.run(['notes', 'delete', 'note-1']), EXIT_CODES.USAGE);
		assert.equal(client.calls.length, 0);
		assert.match(stderr.value, /CONFIRMATION_REQUIRED/);
		assert.equal(await application.run(['notes', 'delete', 'note-1', '--yes']), EXIT_CODES.SUCCESS);
		assert.deepEqual(client.calls[0], { name: 'delete_note', args: { id: 'note-1' } });
	});

	it('requires confirmation for Git additions even when the live tool is not destructive', async () => {
		const { application, client, stderr } = harness({ tools: [addGitTool] });
		assert.equal(await application.run(['git', 'add', '--repo-url', 'https://example.com/repo.git']), EXIT_CODES.USAGE);
		assert.equal(client.calls.length, 0);
		assert.match(stderr.value, /CONFIRMATION_REQUIRED/);
	});

	it('reports tools hidden by account features or endpoint profiles', async () => {
		const { application, stderr } = harness({ tools: [] });
		assert.equal(await application.run(['git', 'status', 'repo-1']), EXIT_CODES.TOOL);
		assert.match(stderr.value, /TOOL_UNAVAILABLE/);
		assert.match(stderr.value, /endpoint profile/);
	});

	it('reports MCP tool error codes and retry details with the tool exit code', async () => {
		const data = { success: false, tool: 'search_knowledge', code: 'rate_limited', error: 'Wait before retrying.', status: 429, retry_after_seconds: 12 };
		for (const result of [{ content: [{ type: 'text', text: JSON.stringify(data) }] }, { structuredContent: { data } }]) {
			const { application, stdout, stderr } = harness({ result: { ...result, isError: true } });
			assert.equal(await application.run(['knowledge', 'search', 'release']), EXIT_CODES.TOOL);
			assert.equal(stdout.value, '');
			assert.deepEqual(JSON.parse(stderr.value), { error: { code: 'rate_limited', message: data.error, details: data } });
		}
	});

	it('reports legacy text errors with the generic tool code', async () => {
		const result = { content: [{ type: 'text', text: 'Legacy tool failure' }], isError: true };
		const { application, stderr } = harness({ result });
		assert.equal(await application.run(['knowledge', 'search', 'release']), EXIT_CODES.TOOL);
		assert.deepEqual(JSON.parse(stderr.value), { error: { code: 'TOOL_ERROR', message: 'Legacy tool failure' } });
	});

	it('never prints the access token in normalized failures', async () => {
		const stdout = new CaptureStream();
		const stderr = new CaptureStream();
		const application = new CliApplication({ env: { STREAMIENT_CLI_ACCESS_TOKEN: 'super-secret' }, stdout, stderr, clientFactory: () => ({ listTools: async () => { throw new Error('failure super-secret'); }, close: async () => {} }) });
		assert.equal(await application.run(['tools', 'list']), EXIT_CODES.INTERNAL);
		assert.doesNotMatch(stderr.value, /super-secret/);
		assert.match(stderr.value, /\[REDACTED\]/);
	});

	it('returns a structured doctor result when the token is missing', async () => {
		const { application, stdout } = harness({ env: {} });
		assert.equal(await application.run(['doctor']), EXIT_CODES.AUTH);
		assert.equal(JSON.parse(stdout.value).checks.token.ok, false);
	});

	it('selects account and custom token environments without exposing secrets', async () => {
		for (const scenario of [
			{ args: ['--account', 'work'], env: { STREAMIENT_CLI_ACCESS_TOKEN_WORK: 'work-secret' }, expected: 'work-secret' },
			{ args: ['--token-env', 'CLIENT_TOKEN'], env: { CLIENT_TOKEN: 'client-secret' }, expected: 'client-secret' },
		]) {
			let selectedToken = '';
			const stdout = new CaptureStream();
			const stderr = new CaptureStream();
			const client = new FakeClient([searchTool]);
			const application = new CliApplication({ env: scenario.env, stdout, stderr, clientFactory: (options) => { selectedToken = options.token; return client; } });
			assert.equal(await application.run(['tools', 'list', ...scenario.args]), EXIT_CODES.SUCCESS);
			assert.equal(selectedToken, scenario.expected);
			assert.doesNotMatch(stdout.value, new RegExp(scenario.expected));
			assert.doesNotMatch(stderr.value, new RegExp(scenario.expected));
		}
	});

	it('reports which account token environment doctor expects', async () => {
		const { application, stdout } = harness({ env: {} });
		assert.equal(await application.run(['doctor', '--account', 'client-a']), EXIT_CODES.AUTH);
		assert.equal(JSON.parse(stdout.value).checks.token.source, 'STREAMIENT_CLI_ACCESS_TOKEN_CLIENT_A');
	});
});

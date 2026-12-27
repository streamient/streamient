import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createMockApi } from '../../../test/mcp/helpers/mock-api.js';
import { startTestServer } from '../../../test/mcp/helpers/test-server.js';
import { FIXTURES } from '../../../test/mcp/helpers/fixtures.js';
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

describe('Streamient CLI over Streamable HTTP MCP', () => {
	let api;
	let server;

	before(async () => {
		api = createMockApi({
			get: async (path) => {
				if (path.startsWith('/decisions/')) return { decision: { version: 1 } };
				if (path === '/notes/507f1f77bcf86cd799439022?mcp=true') return { note: FIXTURES.note };
				if (path === '/notes/507f1f77bcf86cd799439022?mcp=true&include_markdown=true') return { note: { ...FIXTURES.note, markdown_content: '---\ntitle: Original\n---\nBody' } };
				if (path === '/git-repos/507f1f77bcf86cd799439066/status') return { status: 'idle', id: '507f1f77bcf86cd799439066' };
				if (path === '/urls/507f1f77bcf86cd799439022/pages/page-1?offset=2&limit=5&mcp=true') return { page: { text_content: 'Hello' } };
				if (path === '/vault-files/507f1f77bcf86cd799439022?offset=0&limit=4000') return { file: { text_content: 'Vault' } };
				if (path.startsWith('/graph?')) return { nodes: [], edges: [] };
				return {};
			},
			post: async (path, body) => {
				if (path.startsWith('/decisions/')) return { decision: { version: 2 } };
				if (path === '/memories?mcp=compact') return { memory: { ...FIXTURES.memory, title: body.title, content: body.content } };
				if (path === '/search/knowledge') return { results: { notes: { hits: [{ id: '507f1f77bcf86cd799439022', title: 'Release decision' }], found: 4, page: 1 } }, next_cursor: 'next-results' };
				if (path.endsWith('/git-repos')) return { repo: { _id: '507f1f77bcf86cd799439066', repo_url: body.repo_url } };
				return {};
			},
			delete: async () => ({}),
			put: async (path, body) => path.startsWith('/decisions/') ? { decision: { version: 1 } } : { note: { ...FIXTURES.note, ...body } },
		});
		server = await startTestServer(api, { authorize: (req) => req.headers.authorization === 'Token valid-cli-token' });
	});

	after(async () => {
		await server?.close();
	});

	async function run(args) {
		const stdout = new CaptureStream();
		const stderr = new CaptureStream();
		const application = new CliApplication({ env: { STREAMIENT_CLI_ACCESS_TOKEN: 'valid-cli-token' }, stdout, stderr });
		const code = await application.run([...args, '--server', server.url]);
		return { code, stdout: stdout.value, stderr: stderr.value };
	}

	it('discovers the full catalog and runs note, memory, search, graph, and Git commands', async () => {
		const tools = await run(['tools', 'list']);
		assert.equal(tools.code, EXIT_CODES.SUCCESS);
		assert.equal(JSON.parse(tools.stdout).length, 50);

		const note = await run(['notes', 'read', '507f1f77bcf86cd799439022']);
		assert.equal(note.code, EXIT_CODES.SUCCESS);
		assert.equal(JSON.parse(note.stdout).title, FIXTURES.note.title);

		const memory = await run(['memories', 'store', '--title', 'Release choice', '--content', 'Ship the CLI']);
		assert.equal(memory.code, EXIT_CODES.SUCCESS);
		assert.equal(JSON.parse(memory.stdout).title, 'Release choice');

		const search = await run(['knowledge', 'search', 'release decision', '--per-page', '3']);
		assert.equal(search.code, EXIT_CODES.SUCCESS);
		assert.equal(JSON.parse(search.stdout).notes.hits[0].title, 'Release decision');
		const searchTable = await run(['knowledge', 'search', 'release decision', '--per-page', '3', '--table']);
		assert.equal(searchTable.code, EXIT_CODES.SUCCESS);
		assert.match(searchTable.stdout, /notes\s+507f1f77bcf86cd799439022\s+Release decision/);
		assert.match(searchTable.stdout, /notes\s+page: 1\s+found: 4\s+has_more: true/);
		assert.match(searchTable.stdout, /next_cursor: next-results/);

		const graph = await run(['graph', 'show']);
		assert.equal(graph.code, EXIT_CODES.SUCCESS);
		assert.deepEqual(JSON.parse(graph.stdout), { nodes: [], edges: [] });

		const status = await run(['git', 'status', '507f1f77bcf86cd799439066']);
		assert.equal(status.code, EXIT_CODES.SUCCESS);
		assert.deepEqual(JSON.parse(status.stdout), { status: 'idle', id: '507f1f77bcf86cd799439066' });
	});

	it('runs scoped decision aliases and requires confirmation and versions for writes', async () => {
		const key = 'release-choice';
		const projectId = '507f1f77bcf86cd799439099';
		const scope = `project_id=${projectId}`;
		const set = ['decisions', 'set', key, '--project-id', projectId, '--title', 'Release choice', '--content', 'Ship the CLI'];
		const revoke = ['decisions', 'revoke', key, '--project-id', projectId, '--expected-version', '1'];
		const callCount = api.calls.length;

		const missingVersion = await run([...set, '--yes']);
		assert.equal(missingVersion.code, EXIT_CODES.USAGE);
		assert.match(missingVersion.stderr, /MISSING_REQUIRED_ARGUMENT.*expected_version/);

		set.push('--expected-version', '0');
		for (const args of [set, revoke]) {
			const blocked = await run(args);
			assert.equal(blocked.code, EXIT_CODES.USAGE);
			assert.match(blocked.stderr, /CONFIRMATION_REQUIRED/);
		}
		assert.equal(api.calls.length, callCount);

		const created = await run([...set, '--yes']);
		assert.equal(created.code, EXIT_CODES.SUCCESS, created.stderr);
		assert.deepEqual(api.lastCall, { method: 'PUT', path: `/decisions/${key}?${scope}`, body: { expected_version: 0, title: 'Release choice', content: 'Ship the CLI' } });

		const read = await run(['decisions', 'read', key]);
		assert.equal(read.code, EXIT_CODES.SUCCESS, read.stderr);
		assert.equal(api.lastCall.path, `/decisions/${key}?project_id=${FIXTURES.project._id}`);

		const revoked = await run([...revoke, '--yes']);
		assert.equal(revoked.code, EXIT_CODES.SUCCESS, revoked.stderr);
		assert.deepEqual(api.lastCall, { method: 'POST', path: `/decisions/${key}/revoke?${scope}`, body: { expected_version: 1 } });

		const history = await run(['decisions', 'read-history', key, '--project-id', projectId, '--offset', '2', '--limit', '5']);
		assert.equal(history.code, EXIT_CODES.SUCCESS, history.stderr);
		assert.equal(api.lastCall.path, `/decisions/${key}/history?${scope}&offset=2&limit=5`);
	});

	it('enforces and then executes destructive and Git confirmation', async () => {
		const blockedDelete = await run(['notes', 'delete', '507f1f77bcf86cd799439022']);
		assert.equal(blockedDelete.code, EXIT_CODES.USAGE);
		assert.match(blockedDelete.stderr, /CONFIRMATION_REQUIRED/);

		const confirmedDelete = await run(['notes', 'delete', '507f1f77bcf86cd799439022', '--yes']);
		assert.equal(confirmedDelete.code, EXIT_CODES.SUCCESS);
		assert.deepEqual(JSON.parse(confirmedDelete.stdout), { message: 'Note deleted' });
		assert.ok(api.calls.some((call) => call.method === 'DELETE' && call.path === '/notes/507f1f77bcf86cd799439022'));

		const blockedGit = await run(['git', 'add', '--repo-url', 'https://example.com/repo.git']);
		assert.equal(blockedGit.code, EXIT_CODES.USAGE);
		assert.match(blockedGit.stderr, /CONFIRMATION_REQUIRED/);

		const confirmedGit = await run(['git', 'add', '--repo-url', 'https://example.com/repo.git', '--yes']);
		assert.equal(confirmedGit.code, EXIT_CODES.SUCCESS);
		assert.equal(JSON.parse(confirmedGit.stdout).repo_url, 'https://example.com/repo.git');
	});

	it('maps both text readers and passes range arguments', async () => {
		const page = await run(['urls', 'read-page', '507f1f77bcf86cd799439022', 'page-1', '--offset', '2', '--limit', '5']);
		assert.equal(page.code, EXIT_CODES.SUCCESS, page.stderr);
		assert.equal(JSON.parse(page.stdout).text_content, 'Hello');
		const file = await run(['knowledge', 'read-vault-file', '507f1f77bcf86cd799439022']);
		assert.equal(file.code, EXIT_CODES.SUCCESS, file.stderr);
		assert.equal(JSON.parse(file.stdout).text_content, 'Vault');
	});

	it('reports rejected tokens without exposing them', async () => {
		const stdout = new CaptureStream();
		const stderr = new CaptureStream();
		const application = new CliApplication({ env: { STREAMIENT_CLI_ACCESS_TOKEN: 'rejected-cli-token' }, stdout, stderr });
		const code = await application.run(['tools', 'list', '--server', server.url]);
		assert.equal(code, EXIT_CODES.AUTH);
		assert.match(stderr.value, /AUTHENTICATION_FAILED/);
		assert.doesNotMatch(stderr.value, /rejected-cli-token/);
	});

	it('reads original Markdown and sends Markdown updates through discovered schemas', async () => {
		const read = await run(['notes', 'read', '507f1f77bcf86cd799439022']);
		assert.equal(read.code, EXIT_CODES.SUCCESS, read.stderr);
		assert.match(JSON.parse(read.stdout).markdown_content, /title: Original/);
		const markdown = '---\ntitle: Original\n---\nCorrected body';
		const update = await run(['notes', 'update', '507f1f77bcf86cd799439022', `--markdown-content=${markdown}`, '--yes']);
		assert.equal(update.code, EXIT_CODES.SUCCESS, update.stderr);
		assert.deepEqual(api.lastCall.body, { markdown_content: markdown });
	});

});

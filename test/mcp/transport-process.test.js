import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import express from 'express';
import { createTestClient } from './helpers/test-server.js';
import { getMcpAppEndpointUrl, signMcpAccessToken } from '../../modules/oauth.js';

const id = '507f1f77bcf86cd799439011';
const otherId = '507f1f77bcf86cd799439012';
const init = { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local-client', version: '1.0' } } };
const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });

async function backend(t) {
	const requests = [];
	const app = express();
	app.use(express.json({ limit: '25mb' }));
	app.use('/api/v1', (req, res, next) => {
		if (!app.legacyRead && app.retrievalVersion >= 5) res.set('X-Streamient-Retrieval-Version', String(app.retrievalVersion));
		requests.push({ url: req.url, auth: req.headers.authorization, client: req.headers['x-mcp-client'], body: req.body });
		if (app.intercept?.(req, res)) return;
		if (app.failure && !req.url.startsWith('/features')) {
			const { status, code, retry, message = 'sensitive-backend-message' } = app.failure;
			if (retry) res.set('Retry-After', retry);
			return res.status(status).json({ error: message, code });
		}
		if (app.revoked) return res.status(401).send('sensitive-backend-message');
		next();
	});
	app.get('/api/v1/features', (req, res) => {
		const projectId = req.headers.authorization === 'Token second-token' ? otherId : id;
		res.json({ mcp_retrieval_version: app.retrievalVersion, features: { email_ingest: Boolean(app.email), git_sync: false, project_activity: app.projectActivity }, default_project_id: req.query.default_project ? projectId : undefined });
	});
	app.post('/api/v1/search/mcp', (req, res) => {
		if (app.retrievalVersion < 4) return res.sendStatus(404);
		if (req.body.type === 'emails' && !app.email) return res.sendStatus(403);
		const result = { hits: [], found: 0, page: 1 };
		res.json({ mcp_retrieval_version: 4, results: req.body.type ? result : { notes: result }, next_cursor: 'next' });
	});
	app.post('/api/v1/search/knowledge', (_req, res) => res.json({ mcp_retrieval_version: app.retrievalVersion, results: { notes: { hits: [], found: 2, page: 2 }, ...(app.retrievalVersion === 3 ? { pages: { hits: [{ document: { id: 'p', parent_url_id: id, match_offset: 321 } }] } } : {}) }, next_cursor: 'third' }));
	app.get('/api/v1/emails/:id', (_req, res) => res.json({ email: { _id: id } }));
	app.get('/api/v1/emails/:id/thread', (req, res) => res.json({ thread: req.query.mcp ? { emails: [{ _id: id }], page: Number(req.query.page), limit: Number(req.query.limit), total: 1, has_more: false } : [{ _id: id }] }));
	app.get('/api/v1/urls/:id', (req, res) => res.json({ url: { _id: id, text_content: 'Example', next_offset: req.query.offset === undefined ? undefined : 4 } }));
	app.put('/api/v1/urls/:id/guarded', (req, res) => res.json({ url: { _id: id, title: req.body.title, updatedAt: '2026-12-12T14:02:00.000Z' } }));
	app.get('/api/v1/graph', (_req, res) => res.json({ nodes: [], edges: [], metadata: { truncated: true, edges_truncated: true } }));
	app.put('/api/v1/notes/:id', (req, res) => res.json({ note: { _id: id, ...req.body } }));
	app.post('/api/v1/notes', (req, res) => res.json({ note: { _id: id, ...req.body } }));
	app.put('/api/v1/memories/:id', (req, res) => res.json({ memory: { _id: id, ...req.body } }));
	app.post('/api/v1/memories', (req, res) => res.json({ memory: { _id: id, ...req.body } }));
	app.delete('/api/v1/notes/:id', (_req, res) => res.json({ ok: true }));
	app.get('/api/v1/counts', (_req, res) => res.json({ notes: 1 }));
	app.get('/api/v1/notes/:id', (_req, res) => res.status(404).send('sensitive-backend-message'));
	const server = app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => server.close());
	return { app, requests, url: `http://127.0.0.1:${server.address().port}` };
}

function start(t, args, env, execArgv = []) {
	const server = fileURLToPath(new URL('../../apps/mcp/server.js', import.meta.url));
	const stdio = args.includes('--http') ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe';
	const child = spawn(process.execPath, [...execArgv, server, ...args], { stdio, env });
	t.after(() => child.kill());
	let logs = '';
	child.stderr.on('data', chunk => { logs += chunk; });
	return { child, logs: () => logs };
}

test('stdio launch needs only a token and API URL, including heavy calls, and reserves stdout for JSON-RPC', { timeout: 15000 }, async t => {
	const { url, requests } = await backend(t);
	const { child, logs } = start(t, [], { 'ACCESS-TOKEN': 'local-token', API_BASE_URL: url });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let counter = 0;
	async function invoke(request) {
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++counter, ...request }) + '\n');
		const { value } = await lines.next();
		assert.ok(value, logs());
		const reply = JSON.parse(value);
		assert.equal(reply.jsonrpc, '2.0');
		assert.equal(reply.id, counter);
		return reply.result;
	}
	const { instructions } = await invoke(init);
	assert.match(instructions, /Reuse the notes/);
	assert.doesNotMatch(instructions, /email|git sync/i);
	child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
	const { tools } = await invoke({ method: 'tools/list' });
	assert.ok(!tools.some(tool => /email|git_repo/.test(tool.name)));
	assert.ok(!tools.some(tool => tool.name === 'read_page' || tool.name === 'read_vault_file'));
	assert.doesNotMatch(instructions, /next_cursor|next_offset|max_results|keyword/);
	assert.equal((await invoke(call('create_note', { title: 'sensitive-title' }))).structuredContent.data.project_id, id);
	assert.equal((await invoke(call('delete_note', { id }))).isError, undefined);
	const missing = await invoke(call('read_note', { id }));
	assert.equal(missing.isError, true);
	assert.equal(JSON.parse(missing.content[0].text).status, 404);
	assert.doesNotMatch(missing.content[0].text, /sensitive-|notes\//);
	// The mock API predates guarded edits and scoped retrieval. Neither
	// operation may be sent to a server that silently ignores the option.
	for (const request of [call('update_note', { id, expected_updated_at: new Date().toISOString() }), call('search_urls', { query: 'example', project_id: id })]) {
		const result = await invoke(request);
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /Unrecognized key/);
	}
	const closed = once(child, 'close');
	child.stdin.end();
	assert.equal((await lines.next()).done, true);
	assert.deepEqual(await closed, [0, null]);
	assert.deepEqual(requests.map(item => item.url.split('?')[0]), ['/features', '/notes', '/notes/' + id, '/notes/' + id]);
	assert.ok(requests.every(item => item.auth === 'Token local-token'));
	assert.equal(requests[1].client, 'local-client/1.0');
	assert.match(logs(), /mcp_tool_call/);
	assert.doesNotMatch(logs(), /local-token|sensitive-|MongoDB|Memcached/);
});

test('persistent v4 stdio searches keep scoped filters and fail closed on downgrade', { timeout: 15000 }, async t => {
	const { app, requests, url } = await backend(t);
	app.retrievalVersion = 4;
	const { child } = start(t, [], { 'ACCESS-TOKEN': 'local-token', API_BASE_URL: url });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const invoke = async (id, request) => {
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, ...request }) + '\n');
		return JSON.parse((await lines.next()).value).result;
	};
	await invoke(1, init);
	child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
	const search = call('search_notes', { query: 'symbol', project_id: id, mode: 'keyword' });
	assert.equal((await invoke(2, search)).structuredContent.data.found, 0);
	assert.equal(requests.at(-1).body.project_id, id);
	app.retrievalVersion = 0;
	assert.match((await invoke(3, search)).content[0].text, /unsupported_retrieval_version/);
	assert.deepEqual(requests.slice(-2).map(r => r.url), ['/search/mcp', '/search/mcp']);
	child.stdin.end();
});

test('stdio cancellation aborts only the corresponding upstream tool request', { timeout: 15000 }, async t => {
	const { app, url } = await backend(t);
	const { child } = start(t, [], { 'ACCESS-TOKEN': 'local-token', API_BASE_URL: url });
	const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	send({ id: 1, ...init });
	assert.equal(JSON.parse((await lines.next()).value).id, 1);
	send({ method: 'notifications/initialized' });

	const tools = [
		{ request: call('search_knowledge', { query: 'search' }), path: '/search/knowledge' },
		{ request: call('chat', { query: 'chat' }), path: '/chat' },
		{ request: call('get_project_counts'), path: '/counts' },
	].map(tool => ({ ...tool, started: Promise.withResolvers(), closed: Promise.withResolvers() }));
	app.intercept = (req, res) => {
		const tool = tools.find(item => item.path === req.path);
		if (!tool) return false;
		res.once('close', tool.closed.resolve);
		tool.started.resolve(res);
		return true;
	};
	for (const [index, tool] of tools.entries()) send({ id: index + 2, ...tool.request });
	const inflight = await Promise.all(tools.map(tool => tool.started.promise));
	for (const [index, tool] of tools.slice(0, 2).entries()) {
		send({ method: 'notifications/cancelled', params: { requestId: index + 2, reason: 'test cancellation' } });
		await tool.closed.promise;
		assert.ok(inflight.slice(index + 1).every(res => !res.destroyed));
	}
	inflight[2].json({ notes: 1 });
	const reply = JSON.parse((await lines.next()).value);
	assert.equal(reply.id, 4);
	assert.equal(reply.result.structuredContent.data.notes, 1);
	child.stdin.end();
});

async function startHttp(t, settings = {}) {
	const { app, requests, url } = await backend(t);
	const env = {
		API_BASE_URL: url, USE_PINO_LOGGER: 'true', LOG_STDERR: 'true', MCP_RATE_LIMIT_ENABLED: 'false',
		MCP_RATE_LIMIT_WINDOW_MS: '60000', MCP_IP_FLOOD_PER_MINUTE: '300', MCP_UNAUTH_PER_MINUTE: '30', MCP_AUTH_PER_MINUTE: '120',
		MCP_HEAVY_TOOL_PER_MINUTE: '30', MCP_SSE_OPEN_PER_MINUTE: '20', MCP_TOOL_CONCURRENCY: '3', MCP_HEAVY_TOOL_CONCURRENCY: '1', ...settings,
	};
	for (const key of ['APP_URL', 'MCP_BASE_URL', 'JWT_SECRET']) if (process.env[key]) env[key] = process.env[key];
	const { child, logs } = start(t, ['--http'], env, ['--import', new URL('./helpers/http-preload.js', import.meta.url).href]);
	const [port] = await once(child, 'message');
	const invoke = async (request, authorization = 'Token shared-token', path = '/mcp') => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			method: 'POST',
			headers: { authorization, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'x-mcp-client': 'spoof', 'user-agent': 'codex_cli_rs/1.0 sensitive-string' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }),
		});
		const text = await response.text();
		if (!response.ok) return response.status;
		return JSON.parse(response.headers.get('content-type').includes('application/json') ? text : text.split('data: ')[1]).result;
	};
	return { app, requests, invoke, child, logs, port };
}

test('stateless HTTP disconnect aborts a direct tool fetch upstream', { timeout: 15000 }, async t => {
	const { app, invoke, port } = await startHttp(t);
	app.retrievalVersion = 5;
	await invoke(init);
	const started = Promise.withResolvers();
	const closed = Promise.withResolvers();
	app.intercept = (req, res) => {
		if (req.path !== '/search/mcp') return false;
		res.once('close', closed.resolve);
		started.resolve();
		return true;
	};
	const controller = new AbortController();
	const request = fetch(`http://127.0.0.1:${port}/mcp`, {
		method: 'POST',
		headers: { authorization: 'Token shared-token', accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...call('search_notes', { query: 'example' }) }),
		signal: controller.signal,
	});
	await started.promise;
	controller.abort();
	await assert.rejects(request, { name: 'AbortError' });
	await closed.promise;
	assert.equal((await invoke(call('get_project_counts'))).structuredContent.data.notes, 1);
});

test('HTTP validates warm calls and grants, isolates clients, and logs only bounded attribution and timings', { timeout: 20000 }, async t => {
	const { app, requests, invoke, child, logs, port } = await startHttp(t);
	const auth = 'Bearer ' + signMcpAccessToken({ userId: 'user', tenantId: 'tenant', host_id: 'host', clientId: 'registered', scopes: ['mcp:read'], audience: getMcpAppEndpointUrl() });
	for (const result of [await invoke(init, auth), await invoke(init, undefined, '/mcp/app')]) {
		assert.match(result.instructions, /search_notes/);
		assert.doesNotMatch(result.instructions, /search_knowledge|create_link|email|git|URL/);
	}
	assert.ok(!(await invoke({ method: 'tools/list' }, auth)).tools.some(tool => tool.name === 'search_knowledge'));
	assert.equal(await invoke(call('create_note', { title: 'denied' }), auth), 403);
	assert.deepEqual(requests.map(item => item.url), ['/features', '/features', '/features']);
	assert.equal((await invoke(call('get_project_counts'), auth)).structuredContent.data.notes, 1);
	assert.deepEqual(requests.slice(3).map(item => item.url), ['/counts']);
	assert.equal(requests.at(-1).client, 'registered');
	const before = requests.length;
	assert.equal((await invoke(init)).capabilities.experimental['streamient/retrieval'].version, 0);
	await invoke(call('get_project_counts'));
	assert.deepEqual(requests.slice(before).map(item => item.url), ['/features', '/counts']);
	assert.equal(requests.at(-1).client, 'unknown');
	const create = call('create_note', { title: 'sensitive-title' });
	for (const expected of ['/features?default_project=1', '/features']) {
		assert.equal((await invoke(create)).structuredContent.data.project_id, id);
		assert.equal(requests.at(-2).url, expected);
	}
	const overlapping = await Promise.all([invoke(create), invoke(create, 'Token second-token')]);
	assert.deepEqual(overlapping.map(result => result.structuredContent.data.project_id), [id, otherId]);
	for (const req of requests.filter(req => req.url === '/notes')) {
		assert.equal(req.auth, req.body.project === id ? 'Token shared-token' : 'Token second-token');
	}
	const explicit = requests.length;
	assert.equal((await invoke(call('create_note', { title: 'override', project_id: otherId }))).structuredContent.data.project_id, otherId);
	assert.deepEqual(requests.slice(explicit).map(r => r.url), ['/notes']);
	for (const request of [call('get_project_counts', { typo: true }), call('read_email', { id }), call('unknown')]) {
		assert.equal((await invoke(request)).isError, true);
		assert.equal(requests.at(-1).url, '/features');
	}
	const sse = await fetch(`http://127.0.0.1:${port}/sse`, { headers: { authorization: 'Token shared-token' } });
	assert.equal(sse.status, 200);
	const stream = sse.body.pipeThrough(new TextDecoderStream()).getReader();
	let endpoint = '';
	while (!endpoint.includes('\n\n')) {
		const chunk = await stream.read();
		assert.equal(chunk.done, false);
		endpoint += chunk.value;
	}
	const post = () => fetch(new URL(endpoint.match(/data: (\S+)/)[1], sse.url), {
		method: 'POST', headers: { authorization: 'Token shared-token', 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...init }),
	});
	assert.equal((await post()).status, 202);
	app.retrievalVersion = 2;
	assert.equal((await post()).status, 409);
	app.retrievalVersion = 0;
	app.email = true;
	assert.equal((await post()).status, 409);
	app.email = false;
	app.projectActivity = true;
	assert.equal((await post()).status, 409);
	app.revoked = true;
	assert.equal((await post()).status, 401);
	await stream.cancel();
	assert.equal(await invoke(call('get_project_counts')), 401);
	assert.equal(requests.at(-1).url, '/counts');
	assert.equal(await invoke(call('get_project_counts', { typo: true })), 401);
	assert.equal(requests.at(-1).url, '/features');
	assert.equal(await invoke(create), 401);
	assert.equal(requests.at(-1).url, '/features');
	const closed = once(child, 'close');
	child.kill();
	await closed;
	const events = logs().trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
	assert.ok(events.some(event => event.event === 'mcp_request' && event.bootstrap_cache_hit && event.registration_ms >= 0 && event.bootstrap_ms >= 0));
	assert.ok(events.some(event => event.event === 'mcp_tool_call' && event.transport === 'streamable-http' && event.client_source === 'oauth' && event.client === 'registered'));
	assert.ok(events.some(event => event.method === 'initialize' && event.client_source === 'reported' && event.client === 'local-client/1.0'));
	assert.ok(events.some(event => event.client_hint === 'codex_cli_rs' && event.client === 'unknown'));
	assert.doesNotMatch(logs(), /shared-token|second-token|spoof|sensitive-/);
});

test('HTTP returns only known error codes, bounded guidance and retry timing', { timeout: 15000 }, async t => {
	const { app, invoke, logs } = await startHttp(t);
	for (const [status, code, expected, retry, message] of [
		[409, 'stale_record', 'stale_record'],
		[409, 'email_already_exists', 'email_already_exists'],
		[409, 'invalid_email_cursor', 'invalid_email_cursor'],
		[409, 'idempotency_conflict', 'idempotency_conflict'],
		[409, 'idempotency_record_unavailable', 'idempotency_record_unavailable'],
		[400, 'invalid_tags', 'invalid_tags'],
		[409, 'markdown_required', 'markdown_required'],
		[400, 'mixed_markdown_update', 'mixed_markdown_update'],
		[400, 'invalid_cursor', 'invalid_cursor'],
		[409, 'search_changed', 'search_changed'],
		[400, 'note_content_required', 'note_content_required'],
		[400, 'empty_memory_update', 'empty_memory_update'],
		[400, 'empty_url_update', 'empty_url_update'],
		[409, 'sensitive-internal-code', 'conflict'],
		[409, 'stale_record', 'conflict', null, 'sensitive-'.repeat(5000)],
		[500, 'sensitive-internal-code', 'api_error'],
		[429, 'sensitive-internal-code', 'rate_limited', '27'],
	]) {
		app.failure = { status, code, retry, message };
		const reply = await invoke(call('read_note', { id }));
		assert.equal(reply.isError, true);
		assert.doesNotMatch(reply.content[0].text, /sensitive-|notes\//);
		assert.ok(reply.content[0].text.length < 400);
		const payload = JSON.parse(reply.content[0].text);
		assert.equal(payload.status, status);
		assert.equal(payload.code, expected);
		if (retry) assert.equal(payload.retry_after_seconds, 27);
	}
	assert.doesNotMatch(logs(), /sensitive-/);
});

test('HTTP negotiates retrieval v1 and v2 per call and rechecks feature access', { timeout: 15000 }, async t => {
	const { app, invoke, requests } = await startHttp(t);
	app.email = true;
	app.retrievalVersion = 1;
	assert.equal((await invoke(init)).capabilities.experimental['streamient/retrieval'].version, 1);
	assert.equal((await invoke(call('update_note', { id, expected_updated_at: new Date().toISOString(), title: 'updated' }))).structuredContent.data.title, 'updated');
	const search = call('search_knowledge', { query: 'release', max_results: 2 });
	assert.ok((await invoke(search)).structuredContent);
	assert.deepEqual(requests.at(-1).body.options, { mcp: true });
	const cursor = call('search_knowledge', { ...search.params.arguments, cursor: 'second' });
	const attachments = call('read_email', { id, include_attachment_text: true, attachment_offset: 0, attachment_limit: 2 });
	const beforeUnsupported = requests.length;
	for (const request of [cursor, attachments, call('read_email', { id, attachment_offset: 0 }), call('read_email', { id, attachment_limit: 1 })]) {
		const reply = await invoke(request);
		assert.equal(reply.isError, true);
		assert.match(reply.content[0].text, /Unrecognized key/);
	}
	assert.deepEqual(requests.slice(beforeUnsupported).map(r => r.url), ['/features', '/features', '/features', '/features']);
	app.retrievalVersion = 2;
	assert.equal((await invoke(init)).capabilities.experimental['streamient/retrieval'].version, 2);
	assert.equal((await invoke(cursor)).structuredContent.data.next_cursor, 'third');
	assert.equal(requests.at(-1).body.cursor, 'second');
	assert.equal((await invoke(attachments)).structuredContent.data.id, id);
	assert.match(requests.at(-1).url, /include_attachment_text=true&attachment_offset=0&attachment_limit=2/);
	app.email = false;
	assert.equal((await invoke(attachments)).isError, true);
	assert.equal(requests.at(-1).url, '/features');
});

test('HTTP discovers and dispatches the negotiated retrieval schema', { timeout: 15000 }, async t => {
	const { app, invoke, requests } = await startHttp(t);
	app.email = true;
	for (const version of [0, 1, 2, 3, 4, 5]) {
		app.retrievalVersion = version;
		const { capabilities, instructions } = await invoke(init);
		assert.equal(capabilities.experimental['streamient/retrieval'].version, version);
		const { tools } = await invoke({ method: 'tools/list' });
		const properties = Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema.properties]));
		for (const name of ['mode', 'tags', 'page', 'types', 'max_results']) assert.equal(Boolean(properties.search_knowledge[name]), version >= 1);
		assert.ok(properties.search_knowledge.project_id);
		assert.equal(Boolean(properties.search_notes.project_id), version >= 1);
		assert.equal(Boolean(properties.update_note.expected_updated_at), version >= 1);
		assert.equal(Boolean(properties.update_memory.expected_updated_at), version >= 1);
		assert.equal(Boolean(properties.read_page), version >= 1);
		assert.equal(Boolean(properties.read_vault_file), version >= 1);
		assert.equal(Boolean(properties.search_knowledge.cursor), version >= 2);
		assert.equal(Boolean(properties.read_email.include_attachment_text), version >= 2);
		assert.equal(Boolean(properties.read_url.offset), version >= 3);
		assert.equal(Boolean(properties.read_url.full_metadata), version >= 5);
		assert.equal(Boolean(properties.update_url.expected_updated_at), version >= 5);
		assert.equal(Boolean(properties.get_email_thread.page), version >= 3);
		assert.equal(Boolean(properties.get_graph.node_limit), version >= 3);
		for (const name of ['read_note', 'read_memory', 'read_email']) assert.equal(Boolean(properties[name].offset), version >= 5);
		for (const name of ['delete_note', 'delete_memory', 'delete_email', 'delete_url']) assert.equal(Boolean(properties[name].expected_updated_at), version >= 5);
		for (const name of ['create_note', 'store_memory']) assert.equal(Boolean(properties[name].idempotency_key), version >= 5);
		assert.equal(Boolean(properties.list_emails.cursor), version >= 5);
		assert.equal(Boolean(properties.ingest_email.return_full), version >= 5);
		assert.equal(instructions.includes('`types` before applying a combined `max_results` cap'), version >= 1);
		assert.equal(instructions.includes('`next_cursor` as `cursor`'), version >= 2);
		assert.equal(instructions.includes('search_pending'), version >= 3);
		const url = await invoke(call('read_url', { id }));
		assert.equal(url.structuredContent.data.id, id);
		assert.equal(requests.at(-1).url, `/urls/${id}?mcp=true${version >= 3 ? '&offset=0&limit=4000' : ''}`);
		if (version === 5) {
			await invoke(call('read_url', { id, full_metadata: true, limit: 1 }));
			assert.equal(requests.at(-1).url, '/urls/' + id + '?mcp=true&offset=0&limit=1&full_metadata=true');
			const expected_updated_at = '2026-12-12T14:01:00.000Z';
			const edit = await invoke(call('update_url', { id, title: 'Edited', expected_updated_at }));
			assert.equal(requests.at(-1).url, '/urls/' + id + '/guarded?mcp=true');
			assert.deepEqual(requests.at(-1).body, { title: 'Edited', expected_updated_at });
			assert.equal(edit.structuredContent.data.updated_at, '2026-12-12T14:02:00.000Z');
		}
		const thread = await invoke(call('get_email_thread', { id }));
		assert.equal(Array.isArray(thread.structuredContent.data), version < 3);
		assert.equal(requests.at(-1).url, `/emails/${id}/thread${version >= 3 ? '?mcp=true&page=1&limit=20' : ''}${version >= 4 ? '&thread_snapshot=true' : ''}`);
		const graph = await invoke(call('get_graph'));
		assert.equal(graph.structuredContent.data.metadata.edges_truncated, true);
		assert.equal(requests.at(-1).url, version >= 3 ? '/graph?mcp=true&node_limit=100&edge_limit=200' : '/graph');
		if (version === 2) {
			const before = requests.length;
			for (const request of [call('read_url', { id, offset: 0 }), call('get_email_thread', { id, page: 1 }), call('get_graph', { node_limit: 20 })]) {
				const reply = await invoke(request);
				assert.equal(reply.isError, true);
				assert.match(reply.content[0].text, /Unrecognized key/);
			}
			assert.deepEqual(requests.slice(before).map(item => item.url), ['/features', '/features', '/features']);
		}
	}
});

test('project activity uses live full-profile access, explicit scope and opaque cursors', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	const name = 'read_project_activity';
	const request = call(name, { project_id: otherId });
	const list = { method: 'tools/list' };
	const path = `/projects/${otherId}/activity`;
	const cursor = 'opaque+cursor&scope=value';
	const at = '2026-12-20T10:00:00.000Z';
	const decision = { id: 'decision-1', at, type: 'decision', action: 'changed', key: 'cadence', version: 2, actor: 'Workspace member', current: { title: 'Release cadence', content: 'Ship weekly', tags: ['release'], version: 2 }, previous: { title: 'Release cadence', content: 'Ship monthly', tags: [], version: 1 }, state: 'active', supporting_record: null, next_task: null };
	const checkpoint = { id: 'checkpoint-1', at, type: 'checkpoint', task_key: 'rollout', version: 1, title: 'Rollout', stage: 'testing', verified_work: 'Checks passed', delta: '', blockers: '', next_step: 'Deploy', references: ['commit abc'], decision_keys: ['cadence'] };
	app.intercept = (req, res) => {
		if (req.path !== path) return false;
		assert.equal(req.method, 'GET');
		if (req.query.cursor === 'invalid') {
			res.status(400).json({ code: 'invalid_activity_cursor' });
		} else if (req.query.cursor === cursor) {
			res.json({ project_id: otherId, events: [checkpoint], next_cursor: null });
		} else {
			res.json({ project_id: app.activityProjectId ?? otherId, events: [decision], next_cursor: cursor });
		}
		return true;
	};

	app.projectActivity = 'true';
	assert.ok(!(await invoke(list)).tools.some(tool => tool.name === name));
	assert.equal((await invoke(request)).isError, true);
	app.projectActivity = true;
	const tool = (await invoke(list)).tools.find(tool => tool.name === name);
	assert.equal(tool.annotations.readOnlyHint, true);
	assert.deepEqual(tool.inputSchema.required, ['project_id']);
	assert.equal((await invoke(call(name))).isError, true);
	assert.ok(requests.every(req => req.url === '/features'));
	assert.deepEqual((await invoke(request)).structuredContent.data, { project_id: otherId, events: [decision], next_cursor: cursor });
	assert.equal(requests.at(-1).url, path);
	assert.deepEqual((await invoke(call(name, { project_id: otherId, cursor }))).structuredContent.data, { project_id: otherId, events: [checkpoint], next_cursor: null });
	assert.equal(requests.at(-1).url, path + '?' + new URLSearchParams({ cursor }));
	const invalid = await invoke(call(name, { project_id: otherId, cursor: 'invalid' }));
	assert.equal(JSON.parse(invalid.content[0].text).code, 'invalid_activity_cursor');

	app.activityProjectId = id;
	const unverified = await invoke(request);
	assert.equal(JSON.parse(unverified.content[0].text).code, 'activity_unverified');
	assert.equal(unverified.structuredContent, undefined);
	const before = requests.length;
	const auth = 'Bearer ' + signMcpAccessToken({ userId: 'user', tenantId: 'tenant', host_id: 'host', clientId: 'registered', scopes: ['mcp:read'], audience: getMcpAppEndpointUrl() });
	for (const [token, endpoint] of [[undefined, '/mcp/app'], [auth, '/mcp']]) {
		assert.ok(!(await invoke(list, token, endpoint)).tools.some(tool => tool.name === name));
		assert.equal((await invoke(request, token, endpoint)).isError, true);
	}
	app.projectActivity = false;
	assert.equal((await invoke(request)).isError, true);
	assert.deepEqual(requests.slice(before).map(req => req.url), Array(5).fill('/features'));
});

test('SDK discovery validates every request and baseline tools need only their target endpoint', { timeout: 15000 }, async t => {
	const { port, requests, app } = await startHttp(t);
	const client = await createTestClient(`http://127.0.0.1:${port}/mcp`, { requestInit: { headers: { authorization: 'Token sdk-client' } } });
	t.after(() => client.close());
	await client.listTools();
	// The SDK also opens a GET event stream in the background.
	await t.waitFor(() => assert.equal(requests.length, 4));
	assert.deepEqual(requests.map(r => r.url), ['/features', '/features', '/features', '/features']);
	for (let i = 0; i < 2; i++) {
		const result = await client.callTool({ name: 'get_project_counts', arguments: {} });
		assert.equal(result.structuredContent.data.notes, 1);
	}
	assert.deepEqual(requests.slice(4).map(r => r.url), ['/counts', '/counts']);
	app.retrievalVersion = 3;
	const search = await client.callTool({ name: 'search_knowledge', arguments: { query: 'release' } });
	assert.equal(search.structuredContent.data.pages.hits[0].read_args.offset, 321);
	assert.ok(search.structuredContent.data.notes);
	assert.deepEqual(requests.slice(6).map(r => r.url), ['/search/knowledge']);
	assert.ok(requests.at(-1).body.options.include_fields.notes);
	app.revoked = true;
	await assert.rejects(client.callTool({ name: 'get_project_counts', arguments: {} }), /401|Invalid access token/);
});

test('locally limited HTTP calls still authenticate before returning retry guidance', { timeout: 15000 }, async t => {
	const { invoke, app, requests } = await startHttp(t, { MCP_RATE_LIMIT_ENABLED: 'true', MCP_TOOL_CONCURRENCY: '0' });
	const limited = await invoke(call('get_project_counts'));
	assert.equal(limited.isError, true);
	assert.equal(JSON.parse(limited.content[0].text).retry_after_seconds, 1);
	app.revoked = true;
	assert.equal(await invoke(call('get_project_counts')), 401);
	assert.deepEqual(requests.map(r => r.url), ['/features', '/features']);
});

test('cold note and memory writes discover compact support before sending the write', { timeout: 15000 }, async t => {
	const content = 'Full body';
	const create = { title: 'Title', content, project_id: otherId };
	const writes = [
		['create_note', create, '/notes'],
		['update_note', { id, content }, '/notes/' + id],
		['store_memory', create, '/memories'],
		['update_memory', { id, content }, '/memories/' + id],
	];
	for (const [name, args, path] of writes) {
		await t.test(name, async t => {
			const { app, requests, invoke } = await startHttp(t);
			app.retrievalVersion = 5;
			for (let i = 0; i < 2; i++) {
				const receipt = await invoke(call(name, args));
				assert.equal(receipt.structuredContent.data.id, id);
				assert.equal(receipt.structuredContent.data.content, undefined);
			}
			assert.deepEqual(requests.map(r => r.url), ['/features', path + '?mcp=compact', path + '?mcp=compact']);
		});
	}
});

test('cold v5 discovery rejects a legacy read response on a mixed deployment', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	app.retrievalVersion = 5;
	app.email = true;
	app.legacyRead = true;
	const result = await invoke(call('read_email', { id, limit: 1 }));
	assert.equal(JSON.parse(result.content[0].text).code, 'unsupported_retrieval_version');
	assert.deepEqual(requests.map(r => r.url.split('?')[0]), ['/features', '/emails/' + id]);
});

test('v5 reads authenticate once and reject an API downgrade before consuming a full body', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	app.retrievalVersion = 5;
	app.email = true;
	await invoke(init);
	const before = requests.length;
	for (const request of [call('read_email', { id, limit: 1 }), call('get_graph'), call('get_email_thread', { id }), call('read_url', { id })]) {
		assert.ok((await invoke(request)).structuredContent);
	}
	assert.deepEqual(requests.slice(before).map(r => r.url.split('?')[0]), ['/emails/' + id, '/graph', '/emails/' + id + '/thread', '/urls/' + id]);
	app.revoked = true;
	assert.equal(await invoke(call('read_email', { id })), 401);
	app.revoked = false;
	app.retrievalVersion = 4;
	const request = call('read_email', { id, limit: 1 });
	assert.equal(JSON.parse((await invoke(request)).content[0].text).code, 'unsupported_retrieval_version');
	assert.equal((await invoke(request)).isError, true);
	assert.equal(requests.at(-1).url, '/features');
});

test('v4 validates each optimized search in one authenticated call, including after capability changes', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	app.retrievalVersion = 4;
	app.email = true;
	await invoke(init);
	const args = { project_id: id, query: 'symbol', mode: 'keyword', per_page: 2 };
	const search = call('search_knowledge', { ...args, types: ['notes', 'memory'], max_results: 2, cursor: 'cursor' });
	const before = requests.length;
	assert.equal((await invoke(search)).structuredContent.data.next_cursor, 'next');
	assert.deepEqual(requests.at(-1).body, search.params.arguments);
	for (const [name, type] of [['search_urls', 'urls'], ['search_notes', 'notes'], ['search_emails', 'emails'], ['recall_memory', 'memory'], ['search_memory', 'memory']]) {
		assert.equal((await invoke(call(name, args), 'Token second-token')).structuredContent.data.found, 0);
		assert.equal(requests.at(-1).auth, 'Token second-token');
		assert.deepEqual(requests.at(-1).body, { ...args, type });
	}
	assert.deepEqual(requests.slice(before).map(r => r.url), Array(6).fill('/search/mcp'));
	app.email = false;
	assert.equal(await invoke(call('search_emails', args)), 403);
	assert.equal((await invoke(search, undefined, '/mcp/app')).isError, true);
	app.revoked = true;
	assert.equal(await invoke(search), 401);
	app.revoked = false;
	app.retrievalVersion = 0;
	assert.equal((await invoke(search)).isError, true);
	assert.equal((await invoke(search)).isError, true);
	assert.deepEqual(requests.slice(-2).map(r => r.url), ['/search/mcp', '/features']);
});

for (const [name, type, path] of [
	['search_knowledge', undefined, '/mcp'],
	['search_notes', 'notes', '/mcp/app'],
	['recall_memory', 'memory', '/mcp/app'],
	['search_memory', 'memory', '/mcp'],
]) {
	test(`cold stateless ${name} negotiates passage arguments and metadata`, { timeout: 15000 }, async t => {
		for (const optIn of ['argument', 'metadata']) {
			await t.test(optIn, async t => {
				const { app, requests, invoke } = await startHttp(t);
				app.retrievalVersion = 5;
				const query = 'release cadence';
				const request = call(name, optIn === 'argument' ? { query, include_passages: true } : { query });
				if (optIn === 'metadata') request.params._meta = { 'com.streamient/include_passages': true };
				for (let i = 0; i < 2; i++) assert.ok((await invoke(request, undefined, path)).structuredContent);
				assert.deepEqual(requests.map(r => r.url), ['/features', '/search/mcp', '/search/mcp']);
				assert.deepEqual(requests.slice(1).map(r => r.body), Array(2).fill({
					query, per_page: 5, include_passages: true, ...(type ? { type } : {}),
				}));
			});
		}
	});
}

test('legacy stateless searches ignore the passage metadata and keep the strict argument schema', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	app.retrievalVersion = 4;
	const query = 'release cadence';
	const request = call('search_knowledge', { query });
	request.params._meta = { 'com.streamient/include_passages': true };
	for (let i = 0; i < 2; i++) assert.ok((await invoke(request)).structuredContent);
	assert.deepEqual(requests.map(r => r.url), ['/features', '/search/mcp', '/search/mcp']);
	assert.ok(requests.slice(1).every(r => !Object.hasOwn(r.body, 'include_passages')));
	const explicit = await invoke(call('search_knowledge', { query, include_passages: true }));
	assert.equal(explicit.isError, true);
	assert.match(explicit.content[0].text, /Unrecognized key.*include_passages/);
});

test('stateless MCP delivers opt-in passages without widening the ChatGPT app profile', { timeout: 15000 }, async t => {
	const { app, requests, invoke } = await startHttp(t);
	app.retrievalVersion = 5;
	const text = 'Release cadence: Ship every Friday. Staging only.';
	const passage = { field: 'text_content', revision: '2026-12-01T12:00:00.713Z', text, offset: 0, end_offset: text.length,
		total_chars: text.length, clipped_left: false, clipped_right: false, position: 'literal' };
	app.intercept = (req, res) => {
		if (req.path !== '/search/mcp') return false;
		const document = { id: 'chunk-id', source_id: id, project_id: otherId, excerpt: 'Release cadence', match_offset: 0 };
		if (req.body.include_passages) document.source_passage = passage;
		const result = { hits: [{ document }], found: 1, page: 1 };
		res.json({ mcp_retrieval_version: 5, results: req.body.type ? result : { notes: result } });
		return true;
	};
	const args = { project_id: otherId, query: 'release cadence', mode: 'keyword' };
	const search = call('search_knowledge', { ...args, types: ['notes'] });
	search.params._meta = { 'com.streamient/include_passages': true };
	const cold = await invoke(search);
	assert.deepEqual(cold.structuredContent.data.notes.hits[0], {
		id, project_id: otherId, excerpt: 'Release cadence', match_offset: 0, read_tool: 'read_note', read_args: { id, offset: 0 }, source_passage: passage
	});
	assert.deepEqual(requests.map(r => r.url), ['/features', '/search/mcp']);
	assert.deepEqual(requests.at(-1).body, { ...search.params.arguments, per_page: 5, include_passages: true });
	const appPath = '/mcp/app';
	assert.equal((await invoke(search, undefined, appPath)).isError, true);
	const typed = await invoke(call('search_notes', { ...args, include_passages: true }), undefined, appPath);
	assert.equal(typed.structuredContent.data.hits[0].id, id);
	assert.deepEqual(typed.structuredContent.data.hits[0].source_passage, passage);
	const optOut = call('search_notes', { ...args, include_passages: false });
	optOut.params._meta = { 'com.streamient/include_passages': true };
	const regular = await invoke(optOut);
	assert.equal(Object.hasOwn(requests.at(-1).body, 'include_passages'), false);
	assert.equal(Object.hasOwn(regular.structuredContent.data.hits[0], 'source_passage'), false);
});

test('hosted Markdown writes accept 150 KiB, allow a full response and reject requests over 2 MiB', { timeout: 15000 }, async t => {
	const { app, invoke, requests, port } = await startHttp(t);
	app.retrievalVersion = 4;
	await invoke(init);
	const markdown_content = 'x'.repeat(150 * 1024);
	const compact = await invoke(call('update_note', { id, markdown_content }));
	assert.equal(requests.at(-1).body.markdown_content, markdown_content);
	assert.deepEqual(compact.structuredContent.data, { id });
	const full = await invoke(call('update_note', { id, markdown_content, return_full: true }));
	assert.equal(full.structuredContent.data.markdown_content, markdown_content);
	assert.equal(requests.at(-1).body.return_full, undefined);
	const res = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Token shared-token' }, body: JSON.stringify(call('update_note', { id, markdown_content: 'x'.repeat(2 * 1024 * 1024) })) });
	assert.equal(res.status, 413);
	assert.equal((await res.json()).code, 'payload_too_large');
});

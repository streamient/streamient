import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';

import { normalizeCliError } from '../lib/errors.js';
import { StreamientMcpClient, validatedServerUrl } from '../lib/mcp-client.js';

describe('Streamient CLI server URL validation', () => {
	it('accepts HTTPS and loopback HTTP MCP endpoints', () => {
		assert.equal(validatedServerUrl('https://mcp.streamient.com/mcp').toString(), 'https://mcp.streamient.com/mcp');
		assert.equal(validatedServerUrl('http://127.0.0.1:3002/mcp').toString(), 'http://127.0.0.1:3002/mcp');
		assert.equal(validatedServerUrl('http://[::1]:3002/mcp').toString(), 'http://[::1]:3002/mcp');
	});

	it('rejects credentials and remote plaintext HTTP', () => {
		assert.throws(() => validatedServerUrl('https://token@example.com/mcp'), (error) => error.code === 'SERVER_URL_CREDENTIALS');
		assert.throws(() => validatedServerUrl('https://example.com/mcp?access-token=secret'), (error) => error.code === 'SERVER_URL_QUERY');
		assert.throws(() => validatedServerUrl('http://example.com/mcp'), (error) => error.code === 'INSECURE_SERVER_URL');
	});
});


for (const stalled of ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']) {
	it(`times out and closes the stalled ${stalled} request`, { timeout: 5000 }, async (t) => {
		const server = createServer(async (req, res) => {
			if (req.method === 'GET') return res.writeHead(405).end();
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const { id, method, params } = JSON.parse(Buffer.concat(chunks));
			if (method === stalled) {
				res.once('close', markClosed);
				return;
			}
			if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
				res.writeHead(202).end();
				return;
			}
			const result = method === 'initialize'
				? { protocolVersion: params.protocolVersion, serverInfo: { name: 'test-server', version: '1.0.0' }, capabilities: { tools: {} } }
				: { tools: [] };
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
		});
		const { promise: closed, resolve: markClosed } = Promise.withResolvers();
		server.listen(0, '127.0.0.1');
		t.after(() => { server.closeAllConnections(); server.close(); });
		await once(server, 'listening');
		const client = new StreamientMcpClient({ server: `http://127.0.0.1:${server.address().port}/mcp`, token: 'test-token', timeoutMs: 250 });
		try {
			const action = stalled === 'tools/call' ? client.callTool('slow', {}) : client.listTools();
			await assert.rejects(action, error => normalizeCliError(error).code === 'TIMEOUT');
		} finally {
			await client.close();
		}
		await closed;
	});
}

import { join } from 'node:path';
import { hash, readJson, withLock, writeJson } from './local.mjs';

export const resource = 'https://mcp.streamient.com/mcp';
export const issuer = 'https://app.streamient.com/oauth';
export const scope = 'mcp:read';
export const refreshLeadTime = 10000;
const protocol = '2025-06-18';

export async function post(url, body, signal, headers = {}, fetcher = fetch) {
	const response = await fetcher(url, {
		method: 'POST', redirect: 'error', signal,
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body)
	});
	try {
		const type = response.headers.get('content-type')?.split(';')[0];
		if (!response.ok || (type !== 'application/json' && !(type === 'text/event-stream' && headers.accept))) throw new Error('Streamient request failed');
		const chunks = [];
		let size = 0;
		for await (const chunk of response.body) {
			size += chunk.byteLength;
			if (size > 32768) throw new Error('Response too large');
			chunks.push(chunk);
		}
		signal.throwIfAborted();
		const text = Buffer.concat(chunks).toString('utf8');
		if (type === 'application/json') return JSON.parse(text);
		for (const event of text.split(/\r?\n\r?\n/)) {
			const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
			if (!data) continue;
			const message = JSON.parse(data);
			if (message.id === 1) return message;
		}
		throw new Error('MCP response missing');
	} finally {
		await response.body?.cancel().catch(() => {});
	}
}

function tokenClaims(token) {
	const parts = typeof token === 'string' ? token.split('.') : [];
	if (parts.length !== 3 || !parts.every(part => /^[\w-]+$/.test(part))) throw new Error('Invalid grant');
	return JSON.parse(Buffer.from(parts[1], 'base64url'));
}

// This is a local scope and account sanity check. Streamient verifies the token signature.
export function credential(pair, clientId) {
	const claims = tokenClaims(pair?.access_token);
	if (pair.scope !== scope || pair.token_type !== 'Bearer' || !/^[\w-]{32,128}$/.test(pair.refresh_token ?? '') ||
		claims.scope !== scope || claims.iss !== issuer || claims.aud !== resource || claims.token_use !== 'access' ||
		!clientId || claims.client_id !== clientId || typeof claims.sub !== 'string' || !claims.sub ||
		typeof claims.tenantId !== 'string' || !claims.tenantId || !Number.isSafeInteger(claims.exp)) throw new Error('Expected an independent read-only grant');
	return { pair, clientId, account: hash(JSON.stringify([claims.iss, claims.tenantId, claims.sub])), expires: claims.exp * 1000 };
}

export function loadGrant(directory) {
	const saved = readJson(join(directory, 'grant.json'));
	return credential(saved.pair, saved.clientId);
}

export function saveGrant(directory, grant) {
	writeJson(join(directory, 'grant.json'), { pair: grant.pair, clientId: grant.clientId });
}

export async function call(grant, name, args, signal, fetcher) {
	const params = { name, arguments: args, ...(name === 'search_knowledge' ? { _meta: { 'com.streamient/include_passages': true } } : {}) };
	const result = await post(resource, { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, signal, {
		'accept': 'application/json, text/event-stream',
		'mcp-protocol-version': protocol,
		'authorization': `Bearer ${grant.pair.access_token}`
	}, fetcher);
	if (result.jsonrpc !== '2.0' || result.id !== 1 || result.error || result.result?.isError) throw new Error('MCP tool failed');
	return result.result?.structuredContent?.data;
}

export async function refreshGrant(directory, account, signal, fetcher) {
	let grant = loadGrant(directory);
	if (grant.account !== account) throw new Error('Account changed');
	if (grant.expires > Date.now() + refreshLeadTime) return grant;
	return withLock(join(directory, 'grant.json'), async () => {
		grant = loadGrant(directory);
		if (grant.account !== account) throw new Error('Account changed');
		if (grant.expires > Date.now() + refreshLeadTime) return grant;
		const pair = await post(`${issuer}/token`, {
			grant_type: 'refresh_token', client_id: grant.clientId, refresh_token: grant.pair.refresh_token
		}, signal, {}, fetcher);
		const next = credential(pair, grant.clientId);
		if (next.account !== account || next.expires <= Date.now()) throw new Error('Invalid refreshed grant');
		saveGrant(directory, next);
		return next;
	});
}

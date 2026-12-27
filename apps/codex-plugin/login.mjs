import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { credential, issuer, post, resource, saveGrant, scope } from './hooks/streamient.mjs';
import { privateDirectory, storePath, withLock } from './hooks/local.mjs';

export async function login({ directory = storePath, clientName = 'Streamient Codex local retrieval', fetcher, announce = url => console.log(`Open this Streamient consent link in your browser:\n${url}`) } = {}) {
	privateDirectory(directory, true);
	const verifier = randomBytes(32).toString('base64url');
	const state = randomBytes(32).toString('base64url');
	const signal = AbortSignal.timeout(180000);
	const server = createServer();
	server.listen(0, '127.0.0.1');
	try {
		await once(server, 'listening', { signal });
		const origin = `http://127.0.0.1:${server.address().port}`;
		const redirect = `${origin}/callback`;
		const { client_id: clientId } = await post(`${issuer}/register`, {
			client_name: clientName,
			redirect_uris: [redirect],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code']
		}, signal, {}, fetcher);
		if (typeof clientId !== 'string' || !clientId) throw new Error('Registration failed');

		const authorize = new URL(`${issuer}/authorize`);
		authorize.search = new URLSearchParams({
			client_id: clientId, resource, scope, state, response_type: 'code', redirect_uri: redirect, prompt: 'consent',
			code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
		});
		// The link contains public OAuth parameters, never the verifier, code or tokens.
		const callback = new Promise((resolve, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			server.on('request', (req, res) => {
				const url = req.url?.startsWith('/callback?') ? new URL(req.url, origin) : null;
				const valid = req.method === 'GET' && req.headers.host === new URL(origin).host &&
					url?.origin === origin && url.pathname === '/callback' && url.searchParams.get('state') === state;
				res.writeHead(valid ? 200 : 404, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
				res.end(valid ? 'Return to your terminal to check Streamient sign-in.' : '');
				if (valid) resolve(url.searchParams.get('code'));
			});
		});
		const [code] = await Promise.all([callback, Promise.resolve().then(() => announce(authorize))]);
		if (!code) throw new Error('Consent was declined');
		const pair = await post(`${issuer}/token`, {
			grant_type: 'authorization_code', client_id: clientId, resource, code, code_verifier: verifier, redirect_uri: redirect
		}, signal, {}, fetcher);
		const grant = credential(pair, clientId);
		if (grant.expires <= Date.now()) throw new Error('Expired grant');
		await withLock(join(directory, 'grant.json'), () => saveGrant(directory, grant));
	} finally {
		server.close();
		server.closeAllConnections();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await login();
		console.log('Streamient local read-only access is ready.');
	} catch {
		console.error('Streamient sign-in did not complete. Check consent and run login again.');
		process.exitCode = 1;
	}
}

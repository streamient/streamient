import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import express from 'express';
import { once } from 'node:events';
import { compactMetadata } from '../apps/mcp/tools/search-results.js';
import { requireOAuthScopes } from '../middleware/auth.js';

const apiSource = readFileSync(new URL('../routes/api.js', import.meta.url), 'utf8');
const attachmentText = 'A😀é卜𝄞';
const id = '507f1f77bcf86cd799439011';
const host = 'attachment-tenant';

async function setup(t) {
	const app = express();
	const router = express.Router();
	const reads = [];
	let oauthScopes = 'mcp:read mcp:email';
	let featureAccess = true;
	app.use((req, _res, next) => {
		req.authMethod = 'mcp-bridge';
		req.oauthScopes = oauthScopes;
		req.host_id = host;
		next();
	});
	router.use('/emails', (_req, res, next) => featureAccess ? next() : res.sendStatus(403));
	app.use(router);
	const routeStart = apiSource.indexOf("router.get('/emails/:id',");
	vm.runInNewContext(apiSource.slice(routeStart, apiSource.indexOf('\n});', routeStart) + 4) + '\n'
		+ apiSource.slice(apiSource.indexOf('function readOptions('), apiSource.indexOf("router.get('/vault-files/:id',")), {
		router: { get: (path, ...handlers) => router.get(path, ...handlers.map((handler) => (req, res, next) => Promise.resolve(handler(req, res, next)))) },
		requireOAuthScopes, compactMetadata,
		decorateEmailForClient: (email) => email,
		emailIngestService: {
			getEmail: async (hostId, emailId, { mcp, range, bodyRange }) => {
				reads.push([hostId, emailId, mcp, range]);
				if (hostId !== host || emailId !== id) return null;
				const chars = Array.from(attachmentText);
				const email = { _id: id, text_content: 'email body' };
				if (bodyRange) {
					delete email.text_content;
					email.body_text = { text_content: chars.slice(bodyRange.offset, bodyRange.offset + bodyRange.limit).join(''), total_chars: chars.length };
				}
				if (range) email.attachment_text = { text_content: chars.slice(range.offset, range.offset + range.limit).join(''), total_chars: chars.length };
				return email;
			},
		},
	});
	const server = app.listen(0, '127.0.0.1');
	t.after(() => server.close());
	await once(server, 'listening');
	return {
		get: (query, target = id) => fetch(`http://127.0.0.1:${server.address().port}/emails/${target}?mcp=true${query ? '&' + query : ''}`),
		reads,
		setScopes(scopes) { oauthScopes = scopes; },
		disableFeature() { featureAccess = false; },
	};
}

test('email attachment text opt-in uses Unicode code point offsets and keeps the full stored field out of the result', async (t) => {
	const { get, reads } = await setup(t);
	const normal = await (await get()).json();
	assert.deepEqual(normal.email, { _id: id, text_content: 'email body' });
	assert.deepEqual(reads[0], [host, id, true, null]);
	const include = 'include_attachment_text=true';
	const first = await (await get(`${include}&attachment_limit=2`)).json();
	assert.deepEqual(first.email.attachment_text, { text: 'A😀', offset: 0, total_chars: 5, has_more: true, next_offset: 2 });
	assert.ok(!Object.hasOwn(first.email, 'attachment_text_content'));
	const tail = await (await get(`${include}&attachment_offset=2`)).json();
	assert.deepEqual(tail.email.attachment_text, { text: 'é卜𝄞', offset: 2, total_chars: 5, has_more: false, next_offset: null });
	const both = await (await get(include + '&limit=1&offset=1&attachment_limit=2')).json();
	assert.deepEqual(both.email.body_text, { text: '😀', offset: 1, total_chars: 5, has_more: true, next_offset: 2 });
	assert.deepEqual(both.email.attachment_text, first.email.attachment_text);
	assert.equal(both.email.text_content, undefined);
	const beyond = await (await get(`${include}&attachment_offset=99`)).json();
	assert.deepEqual(beyond.email.attachment_text, { text: '', offset: 99, total_chars: 5, has_more: false, next_offset: null });
	assert.equal((await get(include, '507f1f77bcf86cd799439012')).status, 404);
});

test('email attachment text rejects invalid windows and requires the email feature and OAuth scope', async (t) => {
	const { get, reads, setScopes, disableFeature } = await setup(t);
	for (const query of [
		'include_attachment_text=true&attachment_only=true&limit=1', 'attachment_limit=1', 'include_attachment_text=maybe', 'include_attachment_text=true&attachment_limit=0',
		'include_attachment_text=true&attachment_limit=20001', 'include_attachment_text=true&attachment_offset=-1',
		'include_attachment_text=true&attachment_offset=9007199254740992',
	]) {
		const result = await get(query);
		assert.equal(result.status, 400);
		assert.equal((await result.json()).code, 'invalid_attachment_window');
	}
	setScopes('mcp:read');
	let result = await get('include_attachment_text=true');
	assert.equal(result.status, 403);
	assert.equal((await result.json()).code, 'insufficient_scope');
	setScopes('mcp:read mcp:email');
	disableFeature();
	result = await get('include_attachment_text=true');
	assert.equal(result.status, 403);
	assert.deepEqual(reads, []);
});

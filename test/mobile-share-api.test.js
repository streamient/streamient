import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import express, { raw } from 'express';

it('requires mobile write and email access, preserves EML bytes, and scopes email imports to an active project', async () => {
	const source = fs.readFileSync(new URL('../routes/mobile_api.js', import.meta.url), 'utf8');
	const start = source.indexOf("router.post('/emails'");
	const end = source.indexOf("router.post('/note-imports'", start);
	const router = express.Router();
	const imports = [];
	const projectId = '507f1f77bcf86cd799439011';
	const shareId = '30d63464-9507-4816-b99e-ff7603893ec0';
	const requireOAuthScopes = (scope) => {
		assert.equal(scope, 'knowledge:write');
		return (req, res, next) => req.get('authorization') ? next() : res.sendStatus(401);
	};
	const emailAccess = async (req) => req.get('authorization') === 'Bearer email-access';
	const ensureProject = async (req, project) => req.host_id === 'tenant' && project === projectId;
	let inTrash = false;
	const emailIngestService = { ingestEmail: async (user, tenant, input, context) => { imports.push({ user, tenant, input, context }); return inTrash ? { id: '1', in_trash: true } : { id: '1' }; } };
	const mobileService = { normalizeRecord: (type, source) => ({ type, ...source }) };
	const auditCtx = () => ({ channel: 'mobile' });
	const sendError = (res, error) => res.sendStatus(error.status || 500);
	Function('router', 'raw', 'requireOAuthScopes', 'emailAccess', 'ensureProject', 'emailIngestService', 'mobileService', 'auditCtx', 'sendError', source.slice(start, end))(router, raw, requireOAuthScopes, emailAccess, ensureProject, emailIngestService, mobileService, auditCtx, sendError);

	const server = express().use(express.json(), (req, res, next) => { req.host_id = 'tenant'; req.userId = 'user'; next(); }, router)
		.use((error, req, res, next) => res.sendStatus(error.status || 500)).listen(0, '127.0.0.1');
	await once(server, 'listening');
	const url = `http://127.0.0.1:${server.address().port}/emails`;
	const post = (project, contentType, body, authorization = 'Bearer email-access') => fetch(`${url}?project_id=${project}`, { method: 'POST', headers: { 'content-type': contentType, ...(authorization ? { authorization } : {}) }, body });
	const eml = Buffer.from('Subject: First\r\nContent-Type: text/plain\r\n\r\nBody\r\nÿ', 'latin1');
	try {
		assert.equal((await post(projectId, 'message/rfc822', eml, null)).status, 401);
		assert.equal((await post(projectId, 'message/rfc822', eml, 'Bearer read-only-plan')).status, 403);
		assert.equal((await post('other', 'message/rfc822', eml)).status, 404);
		assert.equal((await post(projectId, 'text/plain', 'Some text')).status, 415);
		assert.equal((await post(projectId, 'message/rfc822', Buffer.alloc(0))).status, 400);
		assert.equal((await post(projectId, 'message/rfc822', Buffer.alloc(20_000_001))).status, 413);
		assert.equal(imports.length, 0);

		const response = await post(projectId, 'message/rfc822', eml);
		assert.equal(response.status, 201);
		assert.deepEqual(await response.json(), { record: { type: 'emails', id: '1' } });
		assert.deepEqual(imports[0], { user: 'user', tenant: 'tenant', input: { raw_email: eml, project: projectId }, context: { channel: 'mobile' } });

		const text = { project_id: projectId, subject: 'Shared subject', body: 'Shared body', share_id: shareId };
		assert.equal((await post('', 'application/json', JSON.stringify(text))).status, 201);
		assert.deepEqual(imports[1].input, { project: projectId, parsed_email: { subject: 'Shared subject', text: 'Shared body', message_id: `streamient-mobile-share-${shareId}@streamient.invalid` } });
		inTrash = true;
		const duplicate = await post(projectId, 'message/rfc822', eml);
		assert.equal(duplicate.status, 409);
		assert.deepEqual(await duplicate.json(), { error: 'This email is in Trash. Restore it before importing it again.', code: 'email_in_trash' });
	} finally {
		await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
});

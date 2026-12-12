import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createMockApi } from './helpers/mock-api.js';
import { emailTools } from '../../apps/mcp/tools/emails.js';

const EMAIL_FIXTURE = {
	_id: '507f1f77bcf86cd799439055',
	subject: 'Hello from tests',
	message_id: 'msg-1@example.com',
	from: ['sender@example.com'],
	to: ['to@example.com'],
	cc: [],
	bcc: [],
	text_content: 'hello world',
	references: [],
};

describe('MCP Tools — Emails', () => {
	let api;
	let tools;

	beforeEach(() => {
		api = createMockApi({
			get: async (path) => {
				if (path.includes('/thread?')) return { thread: { emails: [{ _id: EMAIL_FIXTURE._id, subject: EMAIL_FIXTURE.subject }], page: 1, limit: 20, total: 25, has_more: true } };
				if (path.startsWith('/emails?')) return { emails: [EMAIL_FIXTURE] };
				if (path.includes('attachment_only=true')) return { email: { _id: EMAIL_FIXTURE._id, project: '507f1f77bcf86cd799439011', attachment_text: { text: 'x', offset: 2, total_chars: 3, has_more: false, next_offset: null } } };
				if (path.includes('include_attachment_text=true')) return { email: { ...EMAIL_FIXTURE, attachment_text: { text: '😀x', offset: 0, total_chars: 3, has_more: true, next_offset: 2 } } };
				return { email: EMAIL_FIXTURE };
			},
			post: async (path, body) => {
				if (path === '/emails/search') return { results: [EMAIL_FIXTURE] };
				return { email: { ...EMAIL_FIXTURE, ...body } };
			},
			delete: async () => ({}),
		});
		tools = emailTools(api, '507f1f77bcf86cd799439011', 3);
	});

	it('ingest_email posts to /emails', async () => {
		const result = await tools.ingest_email.handler({
			raw_email: 'From: a@example.com\nTo: b@example.com\nSubject: Test\n\nBody',
		});
		assert.equal(api.lastCall.method, 'POST');
		assert.equal(api.lastCall.path, '/emails');
		assert.equal(api.lastCall.body.project, '507f1f77bcf86cd799439011');
		const parsed = result.structuredContent.data;
		assert.equal(parsed.id, EMAIL_FIXTURE._id);
		assert.equal(parsed.message_id, undefined);
	});

	it('read_email sends the attachment window only when requested and returns the page', async () => {
		const { structuredContent: normal } = await tools.read_email.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}?mcp=true`);
		assert.equal(normal.data.attachment_text, undefined);
		const { structuredContent: paged } = await tools.read_email.handler({ id: EMAIL_FIXTURE._id, include_attachment_text: true, attachment_offset: 0, attachment_limit: 2 });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}?mcp=true&include_attachment_text=true&attachment_offset=0&attachment_limit=2`);
		assert.deepEqual(paged.data.attachment_text, { text: '😀x', offset: 0, total_chars: 3, has_more: true, next_offset: 2 });
		assert.equal(paged.data.text_content, 'hello world');
		assert.equal(tools.read_email.inputSchema.attachment_only, undefined);
	});

	it('v4 read_email requests an attachment-only window and returns just the IDs and window', async () => {
		const newer = emailTools(api, '507f1f77bcf86cd799439011', 4);
		assert.equal(newer.read_email.inputSchema.attachment_only.safeParse(true).success, true);
		const { structuredContent } = await newer.read_email.handler({ id: EMAIL_FIXTURE._id, include_attachment_text: true, attachment_only: true, attachment_offset: 2 });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}?mcp=true&include_attachment_text=true&attachment_offset=2&attachment_only=true`);
		assert.deepEqual(structuredContent.data, { id: EMAIL_FIXTURE._id, project_id: '507f1f77bcf86cd799439011', attachment_text: { text: 'x', offset: 2, total_chars: 3, has_more: false, next_offset: null } });
	});

	it('list_emails calls GET /emails with params', async () => {
		const result = await tools.list_emails.handler({ page: 1, limit: 10 });
		assert.equal(api.lastCall.method, 'GET');
		assert.ok(api.lastCall.path.startsWith('/emails?'));
		const parsed = result.structuredContent.data;
		assert.equal(parsed[0].id, EMAIL_FIXTURE._id);
		assert.equal(parsed[0].message_id, undefined);
	});

	it('search_emails posts to /emails/search', async () => {
		const result = await tools.search_emails.handler({ query: 'hello' });
		assert.equal(api.lastCall.method, 'POST');
		assert.equal(api.lastCall.path, '/emails/search');
		assert.equal(api.lastCall.body.per_page, 5);
		const parsed = result.structuredContent.data;
		assert.equal(parsed[0].id, EMAIL_FIXTURE._id);
		assert.equal(parsed[0].message_id, undefined);
	});

	it('search_emails passes optional per_page with MCP output', async () => {
		await tools.search_emails.handler({ query: 'hello', per_page: 3 });
		assert.equal(api.lastCall.body.per_page, 3);
		assert.deepEqual(api.lastCall.body.options, { mcp: true });
	});

	it('get_email_thread requests compact message metadata and keeps page information', async () => {
		const result = await tools.get_email_thread.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(api.lastCall.method, 'GET');
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}/thread?mcp=true&page=1&limit=20`);
		const parsed = result.structuredContent.data;
		assert.deepEqual(parsed, { emails: [{ id: EMAIL_FIXTURE._id, subject: EMAIL_FIXTURE.subject }], page: 1, limit: 20, total: 25, has_more: true });
		await tools.get_email_thread.handler({ id: EMAIL_FIXTURE._id, page: 2, limit: 50 });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}/thread?mcp=true&page=2&limit=50`);
		assert.equal(tools.get_email_thread.inputSchema.limit.safeParse(51).success, false);
		const newer = emailTools(api, '507f1f77bcf86cd799439011', 4);
		const v4 = await newer.get_email_thread.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}/thread?mcp=true&page=1&limit=20&thread_snapshot=true`);
		assert.deepEqual(v4.structuredContent.data, parsed);
	});

	it('delete_email calls DELETE /emails/:id', async () => {
		const result = await tools.delete_email.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(api.lastCall.method, 'DELETE');
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}`);
		const parsed = result.structuredContent.data;
		assert.equal(parsed.message, 'Email deleted');
		assert.equal(result.structuredContent.data.message, 'Email deleted');
	});
});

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
				if (path.includes('/thread?')) return { thread: { emails: [{ _id: EMAIL_FIXTURE._id, subject: EMAIL_FIXTURE.subject, updatedAt: '2026-12-11T13:45:00.123Z' }], page: 1, limit: 20, total: 25, has_more: true } };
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
		const v5 = await emailTools(api, '507f1f77bcf86cd799439011', 5).get_email_thread.handler({ id: EMAIL_FIXTURE._id });
		assert.deepEqual(v5.structuredContent.data.emails[0], { ...parsed.emails[0], updated_at: '2026-12-11T13:45:00.123Z' });
	});

	it('v5 list_emails returns a page envelope with dates and requests scoped continuation', async () => {
		const project = '507f1f77bcf86cd799439011';
		const cursor = 'd57d1b2d-d5c3-4d8a-b219-e9b6fa924d5b';
		const createdAt = '2026-12-10T12:00:00.000Z';
		const updatedAt = '2026-12-11T13:45:00.123Z';
		const v5Api = createMockApi({ get: async () => ({ emails: [{ _id: EMAIL_FIXTURE._id, project, createdAt, updatedAt }], has_more: true, next_cursor: cursor, next_page: null }) });
		const v5 = emailTools(v5Api, project, 5);
		const { structuredContent } = await v5.list_emails.handler({ project_id: project, limit: 5, cursor });
		assert.equal(v5Api.lastCall.path, `/emails?mcp=true&continuation=true&cursor=${cursor}&project=${project}&limit=5`);
		assert.deepEqual(structuredContent.data, {
			emails: [{ id: EMAIL_FIXTURE._id, project_id: project, created_at: createdAt, updated_at: updatedAt }],
			has_more: true, next_cursor: cursor, next_page: null,
		});
		assert.equal(tools.list_emails.inputSchema.cursor, undefined);
	});

	it('v5 read_email leaves body windowing opt-in and returns a code point window', async () => {
		const project = '507f1f77bcf86cd799439011';
		const window = { text: '😀', total_chars: 3, offset: 1, has_more: true, next_offset: 2 };
		const v5Api = createMockApi({ get: async (path) => ({ email: path.includes('&offset=') ? { _id: EMAIL_FIXTURE._id, body_text: window } : EMAIL_FIXTURE }) });
		const v5 = emailTools(v5Api, project, 5);
		assert.equal(v5.read_email.inputSchema.offset.parse(undefined), undefined);
		assert.equal(v5.read_email.inputSchema.limit.parse(undefined), undefined);
		const full = await v5.read_email.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(v5Api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}?mcp=true`);
		assert.equal(full.structuredContent.data.text_content, 'hello world');
		const result = await v5.read_email.handler({ id: EMAIL_FIXTURE._id, offset: 1, limit: 1 });
		assert.equal(v5Api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}?mcp=true&offset=1&limit=1`);
		assert.deepEqual(result.structuredContent.data, { id: EMAIL_FIXTURE._id, body_text: window });
	});

	it('v5 ingest_email defaults to a compact indexed receipt and supports explicit full output', async () => {
		const project = '507f1f77bcf86cd799439011';
		const updatedAt = '2026-12-11T13:45:00.123Z';
		const v5Api = createMockApi({ post: async (path) => ({ email: path === '/emails' ? EMAIL_FIXTURE : { _id: EMAIL_FIXTURE._id, project, subject: EMAIL_FIXTURE.subject, is_indexed: false, updatedAt, text_content: 'older API full body' } }) });
		const v5 = emailTools(v5Api, project, 5);
		const compact = await v5.ingest_email.handler({ parsed_email: { text: 'hello world' } });
		assert.equal(v5Api.lastCall.path, '/emails?mcp=true&return_full=false');
		assert.deepEqual(v5Api.lastCall.body, { project, parsed_email: { text: 'hello world' } });
		assert.deepEqual(compact.structuredContent.data, { id: EMAIL_FIXTURE._id, project_id: project, subject: EMAIL_FIXTURE.subject, updated_at: updatedAt, search_pending: true });
		const full = await v5.ingest_email.handler({ parsed_email: { text: 'hello world' }, return_full: true });
		assert.equal(v5Api.lastCall.path, '/emails');
		assert.equal(full.structuredContent.data.text_content, 'hello world');
		assert.equal(tools.ingest_email.inputSchema.return_full, undefined);
	});

	it('delete_email calls DELETE /emails/:id', async () => {
		const result = await tools.delete_email.handler({ id: EMAIL_FIXTURE._id });
		assert.equal(api.lastCall.method, 'DELETE');
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}`);
		const parsed = result.structuredContent.data;
		assert.equal(parsed.message, 'Email deleted');
		assert.equal(result.structuredContent.data.message, 'Email deleted');
	});

	it('v5 delete_email uses the guarded endpoint when given updated_at', async () => {
		const v5 = emailTools(api, '507f1f77bcf86cd799439011', 5);
		const expected_updated_at = '2026-12-11T13:45:00.123Z';
		await v5.delete_email.handler({ id: EMAIL_FIXTURE._id, expected_updated_at });
		assert.equal(api.lastCall.path, `/emails/${EMAIL_FIXTURE._id}/guarded?expected_updated_at=${encodeURIComponent(expected_updated_at)}`);
		assert.equal(tools.delete_email.inputSchema.expected_updated_at, undefined);
	});
});

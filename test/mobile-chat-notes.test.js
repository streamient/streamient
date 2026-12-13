import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { plainTextFromHtml } from '../modules/html_text.js';

const source = fs.readFileSync(new URL('../routes/mobile_api.js', import.meta.url), 'utf8');
function block(start, end) {
	return source.slice(source.indexOf(start), source.indexOf(end));
}

it('mobile note writes preserve long titles, all tags, rich HTML and literal text', async () => {
	const handlers = {};
	const router = { post: (path, ...steps) => { handlers[path] = steps.at(-1); }, put: (path, ...steps) => { handlers[path] = steps.at(-1); } };
	const globals = {
		router,
		requireOAuthScopes: () => null,
		requireObjectId: null,
		ensureProject: async () => true,
		auditCtx: () => ({}),
		RECORD_VERSION: { safeParse: () => ({ success: true }) },
		log: { error: (error) => assert.fail(String(error.err)) },
		plainTextFromHtml,
		mobileService: { normalizeRecord: (type, doc) => doc },
		noteService: { createNote: async (user, host, data) => data, updateNote: async (host, id, data) => data },
	};
	Function(...Object.keys(globals), block('function tags(', 'function sendError(') + block("router.post('/notes'", "router.post('/urls'"))(...Object.values(globals));
	const title = 'A long title '.repeat(40).trimEnd();
	const tags = ['design, mobile', 'tag'.repeat(100), ...Array.from({ length: 55 }, (_, index) => `topic ${index}`)];
	const content = '<p>Rich <strong>text</strong></p><img src="https://example.test/photo.png" alt="Photo"><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Done</p></li></ul>';
	const original = { title, tags, content, text_content: 'Rich text\nDone <today>', project_id: 'project', expected_updated_at: '2026-12-10T12:01:00Z' };
	const expected = { title, tags, content, text_content: original.text_content, project: 'project' };
	let status, accepted;
	const res = { status(value) { status = value; return this; }, json(value) { accepted = value; } };
	await handlers['/notes']({ body: { ...original, tags: [...tags, tags[0]] } }, res);
	assert.equal(status, 201);
	assert.deepEqual(accepted.record, expected);
	await handlers['/notes/:id']({ body: original, params: { id: 'note' } }, res);
	assert.deepEqual(accepted.record, expected);
	await handlers['/notes/:id']({ body: { ...original, content: '', text_content: '<literal>\n' }, params: { id: 'note' } }, res);
	assert.equal(accepted.record.content, '');
	assert.equal(accepted.record.text_content, '<literal>\n');
});

it('mobile chat sends the final frame after the request ends and stops writing on response close', async () => {
	let handler;
	let disconnect = false;
	const router = { post: (path, ...steps) => { handler = steps.at(-1); } };
	const globals = {
		router, requireOAuthScopes: () => null, aiDailyLimiter: null, auditCtx: () => ({}), emailAccess: async () => true,
		processChatStream: async () => ({ stream: (async function* () { yield 'first'; if (disconnect) response.emit('close'); yield 'last'; })(), metadata: { conversationId: 'thread' } }),
		mobileService: { normalizeSearchReference: (source) => source }, log: { error: (error) => assert.fail(String(error.err)) },
	};
	Function(...Object.keys(globals), block("router.post('/chat/stream'", "router.get('/chat/conversations'"))(...Object.values(globals));
	const request = new EventEmitter();
	request.body = { query: 'test' };
	const response = new EventEmitter();
	const frames = [];
	Object.assign(response, { set() {}, flushHeaders() { queueMicrotask(() => request.emit('close')); }, write: (data) => frames.push(data), end() {} });
	await handler(request, response);
	assert.equal(frames.length, 3);
	assert.match(frames[2], /^event: done\ndata: {"conversation_id":"thread"/);
	frames.length = 0;
	disconnect = true;
	await handler(request, response);
	assert.deepEqual(frames, ['event: token\ndata: {"text":"first"}\n\n']);
});

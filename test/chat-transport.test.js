import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { parseStreamChunks } from '../modules/llm_client.js';
import { slimChatResults } from '../apps/mcp/tools/search-results.js';

test('MCP chat reads the matching attachment chunk even with a body on old records', () => {
	const email = { _type: 'emails', id: 'e', attachment_text_content: 'receipt', attachment_offset: 2800 };
	for (const row of [email, { ...email, text_content: 'unrelated', match_field: 'attachment_text_content' }]) {
		const [result] = slimChatResults([row]);
		assert.deepEqual(result.read_args, { id: 'e', include_attachment_text: true, attachment_only: true, attachment_offset: 2800 });
		assert.equal(result.excerpt, 'receipt');
	}
	assert.deepEqual(slimChatResults([{ ...email, text_content: 'body' }])[0].read_args, { id: 'e' });
});

async function streamReply(provider) {
	const source = readFileSync(new URL('../routes/api.js', import.meta.url), 'utf8');
	const signal = source.slice(source.indexOf('function responseSignal('), source.indexOf("router.post('/chat',"));
	const route = source.slice(source.indexOf("router.post('/chat/search'"), source.indexOf('// ---- Trash ----'));
	let handler;
	const frames = [];
	const res = Object.assign(new EventEmitter(), {
		setHeader() {}, flushHeaders() { this.headersSent = true; },
		write(data) { frames.push(data); }, end(data) { frames.push(data); },
	});
	const globals = {
		router: { post: (...args) => { handler = args.at(-1); } }, aiDailyLimiter: null, getEmailFeatureAccess: async () => true,
		parseStreamChunks, aiChatSearch: (host, query, opts) => provider(res, opts.signal), friendlyChatError: () => 'interrupted', log: { error() {} },
	};
	Function(...Object.keys(globals), signal + route)(...Object.values(globals));
	await handler({ body: { query: 'test', stream: true } }, res);
	return frames;
}

test('legacy chat sends one complete event per token and only one terminal event', async () => {
	const data = Buffer.from('data: {"choices":[{"delta":{"content":"a🚀"}}]}\n\n');
	const split = data.indexOf('🚀') + 1;
	const start = [data.subarray(0, split), data.subarray(split)];
	const token = 'data: {"text":"a🚀"}\n\n';
	assert.deepEqual(await streamReply(() => [...start, Buffer.from('data: [DONE]\n\n')]), [token, 'data: [DONE]\n\n']);
	assert.deepEqual(await streamReply(() => start), [token, 'event: error\ndata: {"error":"interrupted"}\n\n']);
	assert.deepEqual(await streamReply((res, signal) => {
		res.emit('close');
		signal.throwIfAborted();
	}), []);
});

test('MCP keyword chat keeps matching attachment evidence after loading the email record', async () => {
	const { SearchResults } = await import('../modules/search_results.js');
	const id = '507f1f77bcf86cd799439011';
	const doc = { _id: id, subject: 'Report', text_content: 'Unrelated body' };
	const emails = { find: () => ({ select: () => ({ lean: async () => [doc] }) }) };
	const document = { source_id: id, attachment_text_content: 'receipt', attachment_offset: 2800, total_chars: 2807 };
	const search = new SearchResults('host', { models: { emails }, secret: 'test', search: async () => ({ found: 1, hits: [{ document }] }) });
	const { items } = await search.list({ types: ['emails'], query: 'receipt' });
	const [hit] = slimChatResults(items);
	assert.equal(hit.excerpt, 'receipt');
	assert.deepEqual(hit.read_args, { id, include_attachment_text: true, attachment_only: true, attachment_offset: 2800 });
	assert.equal(hit.attachment_text_content, undefined);
});

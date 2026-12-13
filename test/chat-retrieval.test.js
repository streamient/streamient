import assert from 'node:assert/strict';
import test from 'node:test';
import templates from '../config/email_templates.js';
import { SearchFilters } from '../modules/search_filters.js';
import { SearchResults } from '../modules/search_results.js';
import { processChat, processChatStream } from '../services/ai_chat_service.js';
import { memoryTools } from '../apps/mcp/tools/memory.js';

test('tag values cannot set the record type or displace unquoted tags', () => {
	const intent = SearchFilters.intent('list records with tags "notes", blue and "New York"');
	assert.equal(intent.types, null);
	assert.deepEqual(SearchFilters.intent('show notes with tags "do-not-delete" "save"').tags, ['do-not-delete', 'save']);
	assert.equal(SearchFilters.intent('show records with tag qa and delete them'), null);
	for (const query of ['show records with tag "   "', 'tag:"   "']) assert.throws(() => SearchFilters.intent(query), { status: 400 });
	assert.deepEqual(intent.tags, ['notes', 'blue', 'New York']);
	assert.deepEqual(SearchFilters.intent('find memories with tag notes').types, ['memory']);
});

test('exact filters win over conversation context and the web panel owns the only search', async (t) => {
	const list = t.mock.method(SearchResults.prototype, 'list', async () => ({ items: [{ id: 'hit' }], total: 1 }));
	const args = { hostId: 'chat', query: 'show me the notes with tag qa', conversationId: 'previous' };
	const web = await processChatStream({ ...args, webSearch: true });
	assert.equal(list.mock.callCount(), 0);
	assert.deepEqual(web.metadata.searchFilters.tags, ['qa']);
	assert.deepEqual(web.metadata.searchFilters.types, ['notes']);
	for (const result of [await processChat(args), (await processChatStream(args)).metadata]) {
		assert.deepEqual(result.searchFilters, web.metadata.searchFilters);
		assert.equal(result.results[0].id, 'hit');
	}
	assert.equal(list.mock.callCount(), 2);
});

test('MCP chat on older servers returns bounded excerpts and actionable read arguments', async () => {
	const rows = [
		{ _type: 'notes', source_id: 'note', id: 'chunk', text_content: 'x'.repeat(3000) },
		{ _type: 'pages', id: 'page', parent_url_id: 'url' },
		{ _type: 'emails', id: 'email', title: 'Invoice', match_field: 'attachment_text_content', match_offset: 20 },
	];
	const { chat } = memoryTools({ post: async () => ({ answer: 'answer', results: rows }) });
	const { structuredContent: { data } } = await chat.handler({ query: 'compare' });
	assert.equal(data.answer, 'answer');
	const [note, page, email] = data.results;
	assert.equal(note.read_tool, 'read_note');
	assert.deepEqual(note.read_args, { id: 'note' });
	assert.ok(note.excerpt.length <= 400 && !note.text_content);
	assert.deepEqual(page.read_args, { id: 'page', parent_url_id: 'url' });
	assert.equal(email.subject, 'Invoice');
	assert.equal(email.read_args.attachment_offset, 20);
});

test('default trial reminders and expiry describe the Free plan and data retention', () => {
	for (const key of ['trial_ending_3_days', 'trial_ending_24_hours', 'trial_expired']) {
		assert.match(templates[key].html, /Free/);
		assert.doesNotMatch(templates[key].html, /delet|lock|lose access/i);
	}
});

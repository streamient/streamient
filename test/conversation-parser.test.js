import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { parseConversations, sensitive } from '../public/js/conversation_parser.js';

const makeFile = (name, contents) => new File([typeof contents === 'string' ? contents : JSON.stringify(contents)], name);
const fixture = async name => makeFile(name, await readFile(new URL(`./fixtures/conversations/${name}`, import.meta.url), 'utf8'));
const release = async () => JSON.parse(await (await fixture('conversations-000.json')).text())[0];

describe('ChatGPT conversation exports', () => {
	it('orders numbered files, follows only the current branch, and retains visible attribution and times', async () => {
		const [selected, contact, ambiguous] = await parseConversations([
			await fixture('conversations-001.json'), await fixture('conversations-000.json')
		]);
		assert.equal(selected.provider, 'ChatGPT');
		assert.equal(selected.title, 'Release planning');
		assert.equal(selected.time, '2025-12-15T10:00:00.000Z');
		assert.deepEqual(selected.messages.map(({ id, parent }) => ({ id, parent })), [
			{ id: 'question', parent: null }, { id: 'monday', parent: 'question' },
			{ id: 'jamie', parent: 'monday' }, { id: 'regenerated', parent: 'jamie' }
		]);
		assert.equal(selected.messages[1].text, 'Release on Monday.');
		assert.deepEqual(selected.messages[2], {
			id: 'jamie', parent: 'monday', speaker: 'user', name: 'Jamie', time: '2025-12-15T10:05:00.000Z',
			text: 'Move the release to Tuesday so Support can rehearse on Monday. The rollback test is still open.'
		});
		assert.equal(selected.messages[3].text, 'Tuesday release. Resolve the rollback test first.');
		assert.equal(selected.omitted, 8);
		assert.equal(contact.messages[0].time, null);
		assert.ok(sensitive(contact.messages[0].text));
		assert.ok(ambiguous.ambiguous);
		assert.deepEqual(ambiguous.messages, []);
	});

	it('uses the unique leaf if current_node is missing and leaves unknown metadata unset', async () => {
		const [chat] = await parseConversations([makeFile('conversations.json', [{
			id: 'linear', mapping: { start: { parent: null }, finish: { parent: 'start', message: {
				author: { role: 'user' }, content: { content_type: 'multimodal_text', parts: ['Caption', { asset_pointer: 'private-file' }] }
			} } }
		}])]);
		assert.equal(chat.title, null);
		assert.equal(chat.time, null);
		assert.deepEqual(chat.messages, [{ id: 'finish', parent: null, speaker: 'user', time: null, text: 'Caption' }]);
	});

	it('rejects missing, repeated, mismatched, and mixed parts', async () => {
		const part = await fixture('conversations-000.json');
		await assert.rejects(parseConversations([await fixture('conversations-001.json')]), /missing/);
		await assert.rejects(parseConversations([part, part]), /repeated/);
		await assert.rejects(parseConversations([part, makeFile('conversations-002.json', [])]), /missing/);
		await assert.rejects(parseConversations([part, makeFile('conversations_001.json', [])]), /mismatched/);
		await assert.rejects(parseConversations([part, makeFile('conversations.json', [])]), /together/);
		await assert.rejects(parseConversations([part, makeFile('other.json', [])]), /together/);
	});

	it('validates the entire mapping, including branches outside the current conversation path', async () => {
		const missing = await release();
		missing.mapping.friday.parent = 'missing';
		await assert.rejects(parseConversations([makeFile('conversations.json', [missing])]), /missing parent/);

		const cycle = await release();
		cycle.mapping.monday.children = ['jamie'];
		cycle.mapping.friday.parent = 'friday';
		cycle.mapping.friday.children = ['friday'];
		await assert.rejects(parseConversations([makeFile('conversations.json', [cycle])]), /cycle/);
	});

	it('rejects malformed JSON, invalid records, repeated conversation IDs, and configured limit violations', async () => {
		const chat = await release();
		await assert.rejects(parseConversations([makeFile('conversations.json', '[{raw private content')]), /^Error: The ChatGPT export contains invalid JSON\.$/);
		await assert.rejects(parseConversations([makeFile('conversations.json', [{ mapping: {} }])]), /supported ChatGPT/);
		await assert.rejects(parseConversations([makeFile('conversations.json', [chat, chat])]), /duplicate conversation/);
		await assert.rejects(parseConversations(Array(33).fill(makeFile('conversations.json', []))), /32 export files/);
		await assert.rejects(parseConversations([{ size: 64 * 1024 * 1024 + 1 }]), /64 MiB/);
		await assert.rejects(parseConversations([makeFile('conversations.json', '['.repeat(65) + ']'.repeat(65))]), /nesting limit/);
		chat.mapping.jamie.message.content.parts = ['a'.repeat(100_001)];
		await assert.rejects(parseConversations([makeFile('conversations.json', [chat])]), /100,000-character/);
	});
});

describe('likely sensitive text', () => {
	it('recognizes common credentials and contact details without matching routine discussion', () => {
		for (const example of ['fixture@example.test', 'API_KEY=synthetic-secret-example', 'Call +1 415 555 0123',
			'000-00-0000', 'Authorization: Bearer synthetic.fixture.token', '-----BEGIN OPENSSH PRIVATE KEY-----',
			'postgres://example:password@local.invalid', '4111 1111 1111 1111']) assert.ok(sensitive(example), example);
		assert.equal(sensitive('Move the release to Tuesday. The rollback test is still open.'), false);
	});
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('chat history fetches conversations and new chat restores page content', async () => {
	const source = fs.readFileSync(new URL('../public/js/chat.js', import.meta.url), 'utf8');
	const node = () => ({
		isConnected: true, style: {}, listeners: {}, children: [], classList: { add() {}, remove() {} },
		addEventListener(event, listener) { this.listeners[event] = listener; },
		appendChild(child) { this.children.push(child); },
		prepend(child) { this.children.unshift(child); },
		replaceChildren(...children) { this.children = children; },
	});
	const elements = Object.fromEntries(['chat-input', 'chat-send', 'chat-messages', 'clear-chat', 'chat-history-btn', 'chat-project-filter', 'page-content'].map((id) => [id, node()]));
	elements['chat-assistant-avatar-template'] = { content: { cloneNode: node } };
	const calls = [];
	const context = vm.createContext({
		document: { getElementById: (id) => elements[id] || null, createElement: node },
		window: { currentProjectId: 'page', addEventListener(name, handler) { this[name] = handler; } }, loadProjectFilter: async () => {},
		currentConversationId: 'existing', currentChatResults: [],
		api: async (_method, path) => { calls.push(path); return { conversations: [{ conversation_id: 'qa-conversation', title: 'QA conversation' }] }; },
	});
	vm.runInContext(source.slice(source.indexOf('function dismissChatResults()'), source.indexOf('async function loadProjectFilter()')), context);
	vm.runInContext('initChat()', context);
	const project = elements['chat-project-filter'];
	project.value = 'selected';
	project.listeners.change();
	await elements['chat-history-btn'].listeners.click();
	context.window.currentProjectId = 'selected';
	context.window['search-project-changed']();
	assert.deepEqual(calls, ['/chat/conversations?limit=10']);
	assert.equal(elements['chat-messages'].children[0].children[1].textContent, 'QA conversation');
	context.currentConversationId = 'existing';
	assert.doesNotThrow(() => elements['clear-chat'].listeners.click());
	assert.equal(context.currentConversationId, null);
	assert.equal(elements['chat-messages'].children.length, 0);
	assert.equal(context.currentChatResults.length, 0);
});

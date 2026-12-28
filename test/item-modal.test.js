import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../public/js/chat.js', import.meta.url), 'utf8');
const version = '2026-12-13T12:00:00.000Z';
const nextVersion = '2026-12-13T12:00:00.001Z';
const deferred = () => Promise.withResolvers();
const note = (id, fields = {}) => ({ _id: id, title: id, updatedAt: version, ...fields });
const edge = (source, target) => ({ _id: source + '-' + target, source_id: source, source_type: 'notes', target_id: target, target_type: 'memory' });
const noop = () => {};

function setup(respond, globals = {}) {
	const elements = new Map();
	const requests = [];
	const events = [];
	const errors = [];
	let hides = 0;
	class Element {
		value = '';
		checked = false;
		dataset = {};
		style = {};
		handlers = {};
		classes = new Set();
		classList = {
			contains: (name) => this.classes.has(name),
			add: (name) => this.classes.add(name),
			remove: (name) => this.classes.delete(name),
			toggle: (name, force = !this.classes.has(name)) => force ? this.classes.add(name) : this.classes.delete(name),
		};
		content = { querySelectorAll: () => [] };
		addEventListener(name, callback) { this.handlers[name] = callback; }
		querySelector() { return null; }
		querySelectorAll() { return []; }
		setAttribute() {}
		removeAttribute() {}
	}
	const element = (id) => {
		if (!elements.has(id)) elements.set(id, new Element());
		return elements.get(id);
	};
	const modal = element('chat-result-modal');
	const instance = {
		show: () => modal.classList.add('show'),
		hide: () => {
			hides++;
			modal.handlers['hide.bs.modal']();
			modal.classList.remove('show');
			modal.handlers['hidden.bs.modal']();
		},
	};
	const context = vm.createContext({
		URLSearchParams,
		document: {
			getElementById: element,
			createElement(tag) {
				if (tag !== 'div') return new Element();
				return {
					textContent: '',
					get innerHTML() { return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); },
				};
			},
			querySelector: () => modal.classList.contains('show') ? modal : null,
			querySelectorAll: () => [],
			body: { classList: { remove: noop }, style: { removeProperty: noop } },
		},
		BsModal: { getOrCreateInstance: () => instance, getInstance: () => instance },
		window: { currentProjectId: 'selected-project', dispatchEvent: (event) => events.push({ type: event.type, detail: structuredClone(event.detail) }) },
		CustomEvent: class { constructor(type, { detail }) { Object.assign(this, { type, detail }); } },
		api: async (method, path, body) => {
			const request = { method, path, body: structuredClone(body) };
			requests.push(request);
			const response = respond(request);
			if (response !== undefined) return response;
			if (path.startsWith('/connections/')) return { links: [] };
			if (path === '/resolve') return { items: [] };
			if (/\/urls\/[^/]+\/pages\?/.test(path)) return { pages: [], total: 0 };
			throw new Error('Unexpected request ' + method + ' ' + path);
		},
		showError: (message) => errors.push(message),
		showSuccess: noop,
		setTimeout,
		clearTimeout,
		...globals,
	});
	const run = (source) => vm.runInContext(source, context);
	run(script);
	context.window.initResultModalHandlers();
	const open = context.window.openItemModal;
	const click = (id) => element(id).handlers.click();
	const select = (...ids) => ids.forEach((id) => {
		context.relatedId = id;
		run("rmSelectDropdownItem({ dataset: { id: relatedId, type: 'memory', title: relatedId } })");
	});
	const links = () => structuredClone(run('rmSelectedLinks'));
	const writes = () => requests.filter(({ method, path }) => method !== 'GET' && path !== '/resolve');
	return { element, open, click, select, run, links, requests, writes, events, errors, get hides() { return hides; } };
}

test('opening evidence checks the current project, trash and reviewed version before displaying a record', async () => {
	for (const change of [{ project: 'other' }, { updatedAt: nextVersion }, { in_trash: true }, {}]) {
		const modal = setup(({ path }) => {
			if (path === '/notes/note') return { note: note('note', { project: 'selected-project', ...change }) };
		});
		await modal.open('notes', 'note', { evidence: { projectId: 'selected-project', at: version } });
		if (!Object.keys(change).length) assert.equal(modal.element('rm-note-title').value, 'note');
		else {
			assert.match(modal.element('result-modal-loading').textContent, /source changed or moved/);
			assert.equal(modal.element('rm-note-title').value, '');
			assert.equal(modal.element('rm-save-btn').disabled, true);
		}
	}
});

test('a synced source that changes before Markdown loads cannot open as reviewed evidence', async () => {
	for (const type of ['notes', 'memory']) {
		const record = note('record', { project: 'selected-project', obsidian_source: { file_id: 'vault-file' } });
		let download;
		const modal = setup(({ path }) => {
			if (path.endsWith('/record') && !path.startsWith('/connections/')) return { [type === 'notes' ? 'note' : 'memory']: record };
		}, { fetch: async path => {
			download = new URL(path, 'https://example.org');
			return { ok: false, status: 409 };
		} });
		await modal.open(type, 'record', { evidence: { projectId: record.project, at: version } });
		assert.deepEqual(Object.fromEntries(download.searchParams), { record_id: 'record', project_id: record.project, expected_updated_at: version });
		assert.match(modal.element('result-modal-loading').textContent, /source changed or moved/);
		assert.equal(modal.element('rm-save-btn').disabled, true);
		assert.equal(modal.element('rm-delete-btn').disabled, true);
	}
});

test('save and delete stay disabled during canonical Markdown loading and after a failed read', async () => {
	const content = deferred();
	const modal = setup(({ path }) => {
		if (path === '/notes/note') return { note: note('note', { obsidian_source: { file_id: 'vault-file' } }) };
	}, { fetch: () => content.promise });
	const opening = modal.open('notes', 'note');
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(modal.element('rm-save-btn').disabled, true);
	assert.equal(modal.element('rm-delete-btn').disabled, true);
	await modal.click('rm-save-btn');
	await modal.click('rm-delete-btn');
	content.resolve({ ok: false });
	await opening;
	assert.equal(modal.element('rm-save-btn').disabled, true);
	assert.equal(modal.element('rm-delete-btn').disabled, true);
	assert.match(modal.element('result-modal-loading').textContent, /Failed to load/);
	await modal.click('rm-save-btn');
	await modal.click('rm-delete-btn');
	assert.deepEqual(modal.writes(), []);
});

test('guarded edits and deletes keep the loaded version and preserve a conflicted draft and comma tags', async () => {
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/notes/note') return { note: note('note', { tags: ['work', 'parts, labor', 'a "quote"'], project: 'other-project' }) };
		if (method === 'PUT' || method === 'DELETE') throw Object.assign(new Error('Conflict'), { code: 'stale_record' });
	});
	await modal.open('notes', 'note');
	const tagInput = modal.element('rm-note-tags');
	assert.equal(tagInput.value, 'work, "parts, labor", "a \\"quote\\""');
	tagInput.value += '  , "new, tag"  ';
	modal.element('rm-note-title').value = 'My draft';
	await modal.click('rm-save-btn');
	assert.equal(modal.hides, 0);
	assert.equal(modal.element('rm-note-title').value, 'My draft');
	assert.match(modal.errors[0], /record changed/);
	assert.deepEqual(modal.writes()[0].body, { title: 'My draft', content: '', text_content: '', tags: ['work', 'parts, labor', 'a "quote"', 'new, tag'], expected_updated_at: version });
	await modal.click('rm-delete-btn');
	assert.equal(modal.writes()[1].path, '/notes/note/guarded?expected_updated_at=' + encodeURIComponent(version));
	assert.equal(modal.hides, 0);
});

test('editor seeds literal multiline text for a text-only note', async () => {
	const modal = setup(({ path }) => {
		if (path === '/notes/note') return { note: note('note', { text_content: 'First <b>&\nSecond\n\nLast' }) };
	});
	await modal.open('notes', 'note');
	await modal.click('rm-note-tab-edit');
	assert.equal(modal.element('rm-note-editor').innerHTML, '<p>First &lt;b&gt;&amp;<br>Second<br><br>Last</p>');
});

test('a late save uses its original record and links, and double clicks submit only once', async () => {
	const update = deferred();
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/notes/A') return { note: note('A') };
		if (method === 'GET' && path === '/notes/B') return { note: note('B') };
		if (path === '/connections/A') return { links: [edge('A', 'remove-A')] };
		if (path === '/connections/B') return { links: [edge('B', 'keep-B')] };
		if (method === 'PUT' && path === '/notes/A') return update.promise;
		if (method === 'DELETE' && path === '/links/A-remove-A') return {};
		if (path === '/links') return { link: { _id: 'created-link' } };
	});
	await modal.open('notes', 'A');
	modal.element('rm-note-title').value = 'A draft';
	modal.run('rmSelectedLinks = []');
	modal.select('add-A');
	const savingA = modal.click('rm-save-btn');
	assert.equal(modal.element('rm-save-btn').disabled, true);
	await modal.click('rm-save-btn');
	await modal.click('rm-delete-btn');
	await modal.open('notes', 'B');
	update.resolve({ note: note('A', { updatedAt: nextVersion }) });
	await savingA;
	assert.equal(modal.hides, 0);
	assert.equal(modal.element('rm-note-title').value, 'B');
	assert.deepEqual(modal.links().map(({ id }) => id), ['keep-B']);
	assert.deepEqual(modal.writes().map(({ method, path }) => [method, path]), [['PUT', '/notes/A'], ['DELETE', '/links/A-remove-A'], ['POST', '/links']]);
	assert.deepEqual(modal.writes()[2].body, { source_id: 'A', source_type: 'notes', target_id: 'add-A', target_type: 'memory' });
	assert.deepEqual(modal.events, [{ type: 'item-modal-saved', detail: { type: 'notes', id: 'A' } }]);
});

test('a late delete applies only to the record it began on', async () => {
	const deletion = deferred();
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/notes/A') return { note: note('A') };
		if (method === 'GET' && path === '/notes/B') return { note: note('B') };
		if (method === 'DELETE') return deletion.promise;
	});
	await modal.open('notes', 'A');
	const deleting = modal.click('rm-delete-btn');
	await modal.open('notes', 'B');
	deletion.resolve({});
	await deleting;
	assert.match(modal.writes()[0].path, /^\/notes\/A\/guarded\?/);
	assert.deepEqual(modal.events, [{ type: 'item-modal-deleted', detail: { type: 'notes', id: 'A' } }]);
	assert.equal(modal.hides, 0);
	assert.equal(modal.element('rm-note-title').value, 'B');
});

test('late connections and title lookups preserve the next modal and never redefine edited links', async () => {
	const connectionsA = deferred();
	const titlesB = deferred();
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && /^\/notes\/[AB]$/.test(path)) return { note: note(path.at(-1)) };
		if (path === '/connections/A') return connectionsA.promise;
		if (path === '/connections/B') return { links: [edge('B', 'remove-B')] };
		if (path === '/resolve') return titlesB.promise;
		if (method === 'DELETE' && path === '/links/B-remove-B') return {};
		if (path === '/links') return { link: { _id: 'new-link' } };
	});
	const openingA = modal.open('notes', 'A');
	await modal.open('notes', 'B');
	modal.run('rmSelectedLinks = []');
	modal.select('add-B');
	connectionsA.resolve({ links: [edge('A', 'connection-A')] });
	await openingA;
	titlesB.resolve({ items: [{ id: 'remove-B', title: 'B title' }] });
	await Promise.resolve();
	assert.deepEqual(modal.links().map(({ id }) => id), ['add-B']);
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ method, path }) => [method, path]), [['DELETE', '/links/B-remove-B'], ['POST', '/links']]);
});

test('retry after a partial create only submits failed links and uses saved link IDs for later removal', async () => {
	let attempts = 0;
	const modal = setup(({ method, path, body }) => {
		if (method === 'POST' && path === '/notes') return { note: note('created', { updatedAt: nextVersion }) };
		if (method === 'POST' && path === '/links') {
			if (body.target_id === 'retry' && ++attempts === 1) throw new Error('Link service unavailable');
			return { link: { _id: 'link-' + body.target_id } };
		}
		if (method === 'DELETE' && path === '/links/link-succeed') return {};
	});
	await modal.open('notes');
	modal.element('rm-note-title').value = 'Draft';
	modal.select('succeed', 'retry');
	await modal.click('rm-save-btn');
	assert.equal(modal.hides, 0);
	assert.match(modal.errors[0], /retry/);
	assert.equal(modal.element('rm-save-btn').disabled, false);
	modal.run("rmSelectedLinks = rmSelectedLinks.filter((link) => link.id !== 'succeed')");
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ method, path, body }) => [method, path, body?.target_id]), [
		['POST', '/notes', undefined],
		['POST', '/links', 'succeed'],
		['POST', '/links', 'retry'],
		['DELETE', '/links/link-succeed', undefined],
		['POST', '/links', 'retry'],
	]);
	assert.equal(modal.writes()[0].body.project, 'selected-project');
	assert.equal(modal.hides, 1);
});

test('duplicate URLs keep the create draft and never attach links to the existing URL', async () => {
	const modal = setup(({ method, path }) => {
		if (method === 'POST' && path === '/urls') return { duplicate: true, url: { _id: 'exists' } };
	});
	await modal.open('urls', null, { url: 'https://example.com' });
	modal.select('selected');
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ path }) => path), ['/urls']);
	assert.equal(modal.element('rm-url-input').value, 'https://example.com');
	assert.deepEqual(modal.links().map(({ id }) => id), ['selected']);
	assert.match(modal.errors[0], /already saved/);
	assert.equal(modal.hides, 0);
});

test('URL edits only send changed fields and link-only edits skip the record update', async () => {
	const url = { _id: 'url', updatedAt: version, url: 'https://example.com', title: 'Original', crawl_enabled: true, project: 'other-project' };
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/urls/url') return { url };
		if (method === 'PUT' && path === '/urls/url') return { url: { ...url, updatedAt: nextVersion } };
		if (path === '/links') return { link: { _id: 'created-link' } };
	});
	await modal.open('urls', 'url');
	modal.select('new-link');
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ path }) => path), ['/links']);
	await modal.open('urls', 'url');
	modal.element('rm-url-title').value = 'Changed';
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes()[1], { method: 'PUT', path: '/urls/url', body: { title: 'Changed', expected_updated_at: version } });
});

test('Obsidian memory writes contain only canonical Markdown and the loaded version', async () => {
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/memories/memory') return { memory: note('memory', { obsidian_source: { file_id: 'vault-file' } }) };
		if (method === 'PUT' && path === '/memories/memory') return { memory: note('memory', { updatedAt: nextVersion }) };
	}, { fetch: async () => ({ ok: true, text: async () => '# Original' }) });
	await modal.open('memory', 'memory');
	await modal.click('rm-memory-tab-edit');
	modal.element('rm-memory-markdown').value = '# Changed';
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes(), [{ method: 'PUT', path: '/memories/memory', body: { markdown_content: '# Changed', expected_updated_at: version } }]);
});

test('reciprocal links retry only the deletion that failed', async () => {
	let attempts = 0;
	const modal = setup(({ method, path }) => {
		if (method === 'GET' && path === '/notes/note') return { note: note('note') };
		if (path === '/connections/note') return { links: [edge('note', 'related'), edge('related', 'note')] };
		if (method === 'DELETE' && path === '/links/note-related') return {};
		if (method === 'DELETE' && path === '/links/related-note') {
			if (++attempts === 1) throw new Error('Link service unavailable');
			return {};
		}
	});
	await modal.open('notes', 'note');
	assert.deepEqual(modal.links().map(({ id }) => id), ['related']);
	modal.run('rmSelectedLinks = []');
	await modal.click('rm-save-btn');
	assert.equal(modal.hides, 0);
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ path }) => path), ['/links/note-related', '/links/related-note', '/links/related-note']);
	assert.equal(modal.hides, 1);
});

test('opening the rich editor keeps a text-only note unchanged until the first edit', async () => {
	const modal = setup(({ path }) => {
		if (path === '/notes/note') return { note: note('note', { text_content: '  indented    text' }) };
		if (path === '/links') return { link: { _id: 'created-link' } };
	});
	modal.run(`window.StreamientEditor = {
		createEditor(container, { onUpdate }) {
			const editor = { getHTML: () => '<p>indented text</p>', getText: () => 'indented text', destroy() {} };
			window.edit = () => onUpdate(editor);
			return editor;
		}
	}`);
	await modal.open('notes', 'note');
	await modal.click('rm-note-tab-edit');
	modal.select('linked');
	await modal.click('rm-save-btn');
	assert.deepEqual(modal.writes().map(({ path }) => path), ['/links']);
	await modal.open('notes', 'note');
	await modal.click('rm-note-tab-edit');
	modal.run('window.edit()');
	assert.equal(modal.run('rmGetEditorContent().content'), '<p>indented text</p>');
});

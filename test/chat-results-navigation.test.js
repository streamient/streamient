import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

function read(relativePath) {
	return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), 'utf8');
}

function classList(initial) {
	const values = new Set(initial);
	return {
		add(value) { values.add(value); },
		remove(value) { values.delete(value); },
		contains(value) { return values.has(value); },
	};
}

describe('chat result navigation', () => {
	it('preserves the reviewed version and source without using an index timestamp or chunk ID', () => {
		const context = vm.createContext({ window: {} });
		vm.runInContext(read('public/js/chat.js'), context);
		const version = '2026-12-10T13:45:56.123Z';
		const [row, chunk] = context.compactChatResults([{ id: 'a', type: 'notes', project_id: 'p', version }, { id: 'a_0', source_id: 'a', _type: 'notes', updated_at: 1765429200 }]);
		assert.deepEqual({ ...row }, { id: 'a', type: 'notes', project_id: 'p', version });
		assert.equal(chunk.id, 'a');
		assert.equal(chunk.version, '');
	});

	it('dismisses results and restores the current page through one shared path', () => {
		const panel = { classList: classList([]) };
		const page = { classList: classList(['d-none']) };
		const context = vm.createContext({
			console,
			document: { getElementById(id) { return id === 'chat-results-panel' ? panel : id === 'page-content' ? page : null; } },
			window: {},
		});
		vm.runInContext(read('public/js/chat.js'), context);
		vm.runInContext("currentChatResults = [{ id: 'result-1' }]; dismissChatResults();", context);
		assert.equal(vm.runInContext('currentChatResults.length', context), 0);
		assert.equal(panel.classList.contains('d-none'), true);
		assert.equal(page.classList.contains('d-none'), false);
		assert.equal(typeof context.window.dismissChatResults, 'function');
	});

	it('drops old actionable cards when a new move preview is empty', async () => {
		const node = () => ({
			style: {}, classList: classList([]), listeners: {}, appendChild() {}, remove() {}, focus() {},
			addEventListener(event, listener) { this.listeners[event] = listener; },
		});
		const elements = Object.fromEntries(['chat-input', 'chat-send', 'chat-messages', 'chat-results-panel', 'page-content'].map(id => [id, node()]));
		elements['chat-assistant-avatar-template'] = { content: { cloneNode: node } };
		const sent = [];
		const context = vm.createContext({
			window: { addEventListener() {} }, document: { getElementById: id => elements[id], createElement: node },
			makeAvatar: () => '', __user_name: 'Test', AbortController, TextDecoder,
			fetch: async (_, options) => {
				sent.push(JSON.parse(options.body).context_results);
				return new Response('event: done\ndata: {"display_in":"panel","results":[]}\n\n');
			},
		});
		vm.runInContext(read('public/js/chat.js'), context);
		vm.runInContext("initChat(); currentChatResults = [{ id: 'old' }];", context);
		for (const query of ['Move missing notes to project Archive', 'Move these results to project Archive']) {
			elements['chat-input'].value = query;
			await elements['chat-send'].listeners.click();
		}
		assert.deepEqual(sent, [[{ id: 'old' }], []]);
		assert.equal(elements['chat-results-panel'].classList.contains('d-none'), true);
	});

	it('dismisses chat results before loading a selected sidebar section', async () => {
		const source = read('public/js/app.js');
		const navigateSource = source.slice(source.indexOf('async function navigateTo('), source.indexOf('\nwindow.navigateTo = navigateTo;'));
		const events = [];
		const page = { style: {}, innerHTML: '', querySelectorAll() { return []; } };
		const context = vm.createContext({
			ROUTES: { '/memories': { title: 'Memories', partial: '/ajax/section/memories' } },
			JSURL: { stringify() { return ''; } },
			__navigation: null, AbortController, __spaIndex: 0,
			currentProjectId: null,
			document: { getElementById() { return page; }, title: '' },
			executeScripts() { events.push('scripts'); },
			fetch: async () => { events.push('fetch'); return { ok: true, redirected: false, text: async () => '<section>Memories</section>' }; },
			history: { pushState() { events.push('history'); } },
			isLoginRedirect() { return false; },
			isStreamientDemoMode() { return false; },
			isSettingsPath() { return false; },
			demoFetchOptions() {},
			handleDemoExpiredResponse() { return false; },
			makeAvatar: { refresh() {} },
			mountCurrent() { events.push('mount'); },
			openSettingsModal() {},
			redirectToLogin() {},
			setActiveProject(id) { events.push(id); },
			syncLayoutForPath() {},
			unmountCurrent() { events.push('unmount'); },
			window: { dismissChatResults() { events.push('dismiss'); }, location: {} },
		});
		vm.runInContext(navigateSource, context);
		await vm.runInContext("navigateTo('/memories', { projectId: 'A' })", context);
		assert.deepEqual(events, ['dismiss', 'fetch', 'unmount', 'A', 'scripts', 'mount', 'history']);
		assert.equal(page.innerHTML, '<section>Memories</section>');
		events.length = 0;
		context.fetch = async () => { throw Object.assign(new Error('Session changed'), { code: 'signup_reauth' }); };
		assert.equal(await context.navigateTo('/memories', { projectId: 'B' }), false);
		assert.deepEqual(events, ['dismiss']);
		assert.equal(page.style.opacity, '');
		assert.equal(context.window.location.href, undefined);

		const response = Promise.withResolvers();
		context.fetch = () => response.promise;
		const loading = context.navigateTo('/memories', { projectId: 'B' });
		context.window.__sections = { batch: { confirmLeave: async () => { events.push('keep deleting'); return false; } } };
		response.resolve(new Response('Next section'));
		assert.equal(await loading, false);
		assert.deepEqual(events, ['dismiss', 'dismiss', 'keep deleting']);
		assert.equal(page.style.opacity, '');
		assert.equal(page.innerHTML, '<section>Memories</section>');
	});
});

it('keeps the email project and restores browser history when deletion continues', async () => {
	const source = read('public/js/app.js');
	const moves = [];
	let popstate;
	const context = vm.createContext({
		__spaIndex: 2, __currentRoute: '/emails', __navigation: null, AbortController,
		ROUTES: { '/notes': {}, '/emails': {}, '/settings/subscription': {} },
		document: { getElementById: () => ({ style: {} }) },
		URLSearchParams, JSURL: { tryParse: () => ({ project_id: 'other' }) },
		isStreamientDemoMode: () => false, isSettingsPath: path => path.startsWith('/settings'),
		openSettingsModal: () => assert.fail('Back to a full Settings page must ask before leaving Emails'),
		setActiveProject: () => assert.fail('changed project'),
		history: { go: delta => moves.push(delta) },
		window: {
			location: { search: '?g=other' },
			addEventListener: (name, listener) => { if (name === 'popstate') popstate = listener; },
			__sections: { batch: { confirmLeave: async fromHistory => { assert.equal(fromHistory, true); return false; } } },
		},
	});
	vm.runInContext(source.slice(source.indexOf('async function navigateTo('), source.indexOf('// Global link interception')), context);
	for (const spaIndex of [1, 3]) {
		context.history.state = { spaPath: spaIndex === 1 ? '/settings/subscription' : '/notes', spaIndex };
		await popstate({ state: context.history.state });
		await popstate({ state: { spaPath: '/emails', spaIndex: 2 } });
	}
	assert.deepEqual(moves, [1, -1]);
	let decide;
	context.window.__sections.batch.confirmLeave = () => new Promise(resolve => { decide = resolve; });
	context.history.state = { spaPath: '/notes', spaIndex: 1 };
	const first = popstate({ state: context.history.state });
	context.history.state = { spaPath: '/dashboard', spaIndex: 0 };
	await popstate({ state: context.history.state });
	context.navigateTo = path => moves.push(path);
	delete context.window.__sections.batch.confirmLeave;
	decide(true);
	await first;
	assert.deepEqual(moves, [1, -1, '/dashboard']);
});

it('discards late responses without prompting or redirecting and lets Back supersede a link', async () => {
	const source = read('public/js/app.js');
	const page = { style: {}, innerHTML: 'Emails' };
	const events = [];
	let popstate;
	const context = vm.createContext({
		__spaIndex: 2, __currentRoute: '/emails', __navigation: null, AbortController, URLSearchParams,
		ROUTES: { '/notes': { partial: 'Notes' }, '/memories': { partial: 'Memories' } },
		isStreamientDemoMode: () => false, isSettingsPath: () => false, demoFetchOptions: options => options,
		handleDemoExpiredResponse: () => false, isLoginRedirect: () => false,
		document: { getElementById: () => page }, makeAvatar: { refresh() {} },
		unmountCurrent() {}, syncLayoutForPath() {}, executeScripts() {}, mountCurrent(path) { events.push(path); },
		history: { go(delta) { events.push(delta); } },
		window: { location: { search: '' }, addEventListener(name, fn) { popstate = fn; } },
	});
	vm.runInContext(source.slice(source.indexOf('async function navigateTo('), source.indexOf('// Global link interception')), context);
	const go = (spaPath, spaIndex) => popstate({ state: context.history.state = { spaPath, spaIndex } });
	for (const status of [200, 503, 'offline']) {
		const response = Promise.withResolvers();
		context.fetch = () => response.promise;
		const back = go('/memories', 1);
		context.window.__sections = { batch: { confirmLeave() { events.push('prompt'); return false; } } };
		await go('/emails', 2);
		if (status === 'offline') response.reject(new TypeError('Network error'));
		else response.resolve(new Response('Memories', { status }));
		await back;
		assert.deepEqual(events, []);
		assert.equal(context.window.location.href, undefined);
		assert.equal(page.innerHTML, 'Emails');
		delete context.window.__sections;
	}

	const stale = Promise.withResolvers();
	context.fetch = path => path === 'Memories' ? stale.promise : new Response(path);
	const earlier = go('/memories', 1);
	await go('/notes', 0);
	stale.reject(Object.assign(new Error('Session changed'), { code: 'signup_reauth' }));
	await earlier;
	assert.deepEqual(events, ['/notes']);
	assert.equal(context.__spaIndex, 0);
	events.length = 0;

	const late = Promise.withResolvers();
	let interrupted;
	context.fetch = (path, { signal }) => {
		if (path !== 'Memories') return new Response(path);
		interrupted = signal;
		return late.promise;
	};
	const link = context.navigateTo('/memories');
	const back = go('/notes', 1);
	assert.equal(interrupted.aborted, true);
	late.resolve(new Response('Memories'));
	assert.equal(await link, false);
	await back;
	assert.deepEqual(events, ['/notes']);
	assert.equal(context.__spaIndex, 1);
	assert.equal(page.innerHTML, 'Notes');
	assert.equal(page.style.opacity, '');
});

it('restores canceled Back and Forward entries including repeated Back', async () => {
	const source = read('public/js/app.js');
	const moves = [];
	let popstate;
	const context = vm.createContext({
		__spaIndex: 2, __currentRoute: '/notes', __navigation: null, URLSearchParams,
		history: { go: delta => moves.push(delta) },
		window: { location: { search: '' }, addEventListener(name, fn) { popstate = fn; } },
		navigateTo: async () => false,
	});
	vm.runInContext(source.slice(source.indexOf('// Popstate for back/forward'), source.indexOf('// Global link interception')), context);
	const go = spaIndex => popstate({ state: context.history.state = { spaPath: '/memories', spaIndex } });
	await go(1);
	await go(3);
	assert.deepEqual(moves, [1, -1]);
	assert.equal(context.__spaIndex, 2);
	const keep = Promise.withResolvers();
	context.navigateTo = () => keep.promise;
	const duringDelete = go(1);
	context.window.__sections = { batch: { confirmLeave() { assert.fail('Asked twice'); } } };
	await go(0);
	keep.resolve(false);
	await duringDelete;
	assert.deepEqual(moves, [1, -1, 2]);
});

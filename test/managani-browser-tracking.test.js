import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = (filename) => readFileSync(new URL(`../public/js/${filename}.js`, import.meta.url), 'utf8');
const pages = {
	'/dashboard': { feature: 'projects', section: 'overview' },
	'/notes': { feature: 'notes', section: 'list' },
	'/search': { feature: 'search', section: 'results' },
	'/news': { feature: 'news', section: 'news' },
	'/settings/profile': { feature: 'settings', section: 'profile' },
};
const snapshot = (value) => JSON.parse(JSON.stringify(value));

function mockApp(path = '/search') {
	const handlers = { document: {}, window: {} };
	const content = { dataset: {}, style: {} };
	const history = {
		state: { spaPath: path },
		replaceState(state, _, url) {
			this.state = state;
			if (url) location.pathname = url.split('?')[0];
		},
		pushState(state, _, url) { this.replaceState(state, _, url); },
	};
	const location = { pathname: path, href: `https://example.test${path}?q=private-query`, search: '?q=private-query' };
	const document = {
		currentScript: { dataset: { pageContext: JSON.stringify(pages), workspaceId: 'workspace-1' } },
		getElementById: (id) => id === 'page-content' ? content : null,
		addEventListener: (name, handler) => { handlers.document[name] = handler; },
		querySelector: () => null,
		title: 'Private title',
		referrer: 'https://example.test/previous?secret',
	};
	const js = vm.createContext({
		console: { error() {} },
		document,
		history,
		window: { __currentRoute: path, addEventListener: (name, handler) => { handlers.window[name] = handler; }, history, location },
	});
	vm.runInContext(source('managani_tracking'), js);
	return { js, handlers, document, window: js.window, history, content };
}

function queuedEvents(window) {
	return snapshot(window.Managani._queue.map(({ args }) => args));
}

test('the browser queues navigation context and emits static labels without location or control content', () => {
	const { window, handlers, content } = mockApp();
	assert.deepEqual(queuedEvents(window), []);
	assert.equal(content.dataset.managaniFeature, 'search');
	window.streamientTracking.pageview('/search?query=private-query');
	window.streamientTracking.pageview('/notes');

	const form = {
		tagName: 'FORM',
		dataset: { managaniLabel: 'Search' },
		closest: () => null,
		value: 'private-query',
		textContent: 'private-label',
		href: 'https://example.test/private-url',
	};
	handlers.document.submit({ target: form });
	const link = { tagName: 'A', dataset: {}, closest: () => null, href: 'https://example.test/private-link', textContent: 'Private link' };
	const child = { closest: (selector) => selector.startsWith('[data-managani-ignore]') ? null : link };
	handlers.document.click({ target: child });
	handlers.document.click({ target: { closest: () => link } });
	assert.deepEqual(queuedEvents(window), [
		['pageview', { page: '/notes', feature: 'notes', section: 'list', surface: 'in_app', app_instance: 'streamient', workspace_id: 'workspace-1' }],
		['ui_submit', { page: '/notes', feature: 'notes', section: 'list', surface: 'in_app', app_instance: 'streamient', workspace_id: 'workspace-1', element_text: 'Search', diagnostic: true }],
		['ui_click', { page: '/notes', feature: 'notes', section: 'list', surface: 'in_app', app_instance: 'streamient', workspace_id: 'workspace-1', element_text: 'Link', diagnostic: true }],
	]);

	const events = [];
	window.Managani = { track(event, metadata) { events.push([event, metadata]); } };
	const settings = {
		dataset: {},
		hasAttribute: () => true,
		closest: (selector) => selector.startsWith('[data-managani-ignore]') ? null : settings,
	};
	window.streamientTracking.settingsView('/settings', settings);
	assert.deepEqual(snapshot(events), [
		['ui_dialog_open', { page: '/notes', feature: 'settings', section: 'profile', surface: 'in_app', app_instance: 'streamient', workspace_id: 'workspace-1', diagnostic: true }],
	]);
});

test('the app router tracks committed SPA views including same-route navigation and history restores', async () => {
	const { js, window } = mockApp();
	Object.assign(js, {
		ROUTES: { '/notes': { title: 'Notes', partial: '/ajax/section/notes' }, '/search': { title: 'Search', partial: '/ajax/section/search' } },
		__isNavigating: false,
		currentProjectId: null,
		demoFetchOptions() {},
		executeScripts() {},
		fetch: async () => ({ ok: true, text: async () => '<section></section>' }),
		handleDemoExpiredResponse: () => false,
		isLoginRedirect: () => false,
		isSettingsPath: () => false,
		isStreamientDemoMode: () => false,
		makeAvatar: { refresh() {} },
		mountCurrent() {},
		syncLayoutForPath() {},
		unmountCurrent() {},
	});
	const app = source('app');
	vm.runInContext(app.slice(app.indexOf('async function navigateTo('), app.indexOf('\nwindow.navigateTo = navigateTo;')), js);
	await js.navigateTo('/notes');
	await js.navigateTo('/notes');
	await js.navigateTo('/search', { popstate: true });
	js.fetch = async () => ({ ok: false });
	await js.navigateTo('/notes');
	assert.deepEqual(queuedEvents(window).map(([, metadata]) => metadata.page), ['/notes', '/notes', '/search']);
});

test('news pageviews follow successful archive opening, returning, and browser forward once each', async () => {
	const { js, window, handlers, document, history, content } = mockApp('/notes');
	const originalElement = document.getElementById;
	const archive = { dataset: {}, querySelector: () => null };
	const drawer = { dataset: {}, addEventListener() {} };
	window.BsOffcanvas = { getOrCreateInstance: () => ({ show() {}, hide() {} }) };
	document.getElementById = (id) => ({ 'product-updates-drawer': drawer, 'product-updates-news': archive })[id] || originalElement(id);
	vm.runInContext(source('product_updates'), js);
	const clickNews = () => handlers.document.click({
		target: { closest: () => true },
		preventDefault() {},
	});
	const settled = () => new Promise(setImmediate);

	clickNews();
	clickNews();
	await settled();
	assert.equal(window.location.pathname, '/news');
	assert.equal(content.dataset.managaniFeature, 'notes');
	history.replaceState({ spaPath: '/notes', productNewsReturn: true }, '', '/notes');
	handlers.window.popstate({ state: history.state });
	await settled();
	handlers.window.popstate({ state: history.state });
	await settled();
	history.replaceState({ productNews: true }, '', '/news');
	handlers.window.popstate({ state: history.state });
	await settled();

	assert.deepEqual(queuedEvents(window).map(([, metadata]) => metadata.page), ['/news', '/notes', '/news']);
});

test('opening the initial news document does not repeat the server pageview', async () => {
	const { js, window, handlers, document } = mockApp('/news');
	const archive = { dataset: {}, querySelector: () => null };
	const drawer = { dataset: {}, addEventListener() {} };
	window.BsOffcanvas = { getOrCreateInstance: () => ({ show() {}, hide() {} }) };
	document.getElementById = (id) => ({ 'product-updates-drawer': drawer, 'product-updates-news': archive })[id] || null;
	vm.runInContext(source('product_updates'), js);
	handlers.document.DOMContentLoaded();
	await new Promise(setImmediate);
	assert.deepEqual(queuedEvents(window), []);
});

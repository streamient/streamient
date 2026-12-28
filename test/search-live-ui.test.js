import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../public/js/search_results.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const note = { id: '1', type: 'notes', version: '1' };
const other = { id: '2', type: 'notes', version: '1' };
const results = { filters: { query: 'old', project_id: 'original', tags: ['tag'], types: ['notes'] }, items: [note, other], total: 4, page: 1, pages: 2, per_page: 2 };
const response = (item, removed = false) => ({ outcomes: [{ type: item.type, id: item.id, success: true, removed, item: removed ? null : item, html: item.id }] });

class Control {
	handlers = {};
	classList = { toggle() {} };
	selectedOptions = [];
	setAttribute(name, value) { this[name] = value; }
	addEventListener(name, handler) { (this.handlers[name] ||= []).push(handler); }
	fire(name, attrs = {}) {
		for (const handler of this.handlers[name]) handler({ currentTarget: this, preventDefault() {}, ...attrs });
	}
}

class Picker {
	constructor(control) { this.control = control; }
	clear() {}
	clearOptions() {}
	addOptions() {}
	setValue(values) { this.control.selectedOptions = values.map((value) => ({ value })); }
}

class SearchUI {
	requests = [];
	errors = [];
	controls = new Map();
	rows = new Map();
	window = new Control();
	control = (id) => {
		if (!this.controls.has(id)) this.controls.set(id, Object.assign(new Control(), { id }));
		return this.controls.get(id);
	};
	row(key) {
		const checkbox = {};
		return { dataset: { searchKey: key }, querySelector: () => checkbox, contains: () => false, remove: () => this.rows.delete(key), replaceWith: (next) => this.rows.set(key, next) };
	}
	async mount(data = results, beforeMount) {
		const ui = this;
		const list = this.control('search-list');
		Object.defineProperty(list, 'innerHTML', { set(keys) {
			ui.rows.clear();
			for (const key of keys) ui.rows.set(key, ui.row(key));
		} });
		list.appendChild = (row) => this.rows.set(row.dataset.searchKey, row);
		const root = {
			querySelector: (selector) => selector.startsWith('#') ? this.control(selector.slice(1)) : this.rows.get(selector.split('"')[1]),
			querySelectorAll: (selector) => selector === '.search-result' ? [...this.rows.values()] : [],
		};
		const document = { getElementById: () => root, createElement: () => ({ set innerHTML(id) { this.content = { firstElementChild: ui.row('notes:' + id) }; } }) };
		const api = (method, path, body) => method === 'GET' ? Promise.resolve({ tags: ['tag'] }) : new Promise((resolve, reject) => this.requests.push({ path, body, resolve, reject }));
		const history = { replaceState: (state, _, url) => { this.saved = JSON.parse(url.searchParams.get('search')); } };
		const context = { window: this.window, document, api, history, URL, URLSearchParams, location: new URL('https://example.org/search'), CSS: { escape: (key) => key }, Picker, showError: (message) => this.errors.push(message), setActiveProject: (id) => { this.window.currentProjectId = id; }, openResultModal: (item) => { this.preview = item; } };
		vm.runInNewContext(script.replace("import('/static/js/vendor.js')", '({ TomSelect: Picker })'), context);
		await beforeMount?.(context, this.window.__sections.search);
		this.window.__sections.search.mount();
		const initial = this.requests.shift();
		await this.resolveResults(initial, data);
		return initial.body;
	}
	async resolveResults(request, data) {
		request.resolve({ ...data, html: data.items.map((item) => item.type + ':' + item.id) });
		await tick();
	}
	click(key, open = false) {
		const row = this.rows.get(key);
		this.control('search-list').fire('click', { target: { matches: () => !open, checked: true, closest: (selector) => selector === '.search-result' || open ? row : null } });
	}
	selectAll() {
		const checkbox = this.control('search-select-all');
		checkbox.checked = true;
		checkbox.fire('change');
		return this.requests.shift();
	}
	live(name, id) {
		this.window.fire('note:' + name, { detail: { id } });
		return this.requests.shift();
	}
}

describe('search requests and live reconciliation', () => {
	it('keeps the latest palette query while the search page is loading', async () => {
		const ui = new SearchUI();
		let starts = 0;
		const request = await ui.mount(results, async (context, search) => {
			const loading = Promise.withResolvers();
			context.navigateTo = () => ++starts === 1 ? loading.promise : false;
			const first = search.open({ query: 'first' });
			await search.open({ query: 'latest', project_id: 'chosen' });
			loading.resolve();
			await first;
		});
		assert.equal(starts, 1);
		assert.equal(request.query, 'latest');
		assert.equal(request.project_id, 'chosen');
	});

	it('preserves the applied filters, page and selection on failure and ignores late responses', async () => {
		const ui = new SearchUI();
		await ui.mount();
		ui.click('notes:1');
		ui.control('search-next').fire('click');
		const failedPage = ui.requests.shift();
		assert.equal(failedPage.body.page, 2);
		failedPage.reject(new Error('failed page'));
		await tick();
		assert.equal(ui.control('search-page-number').textContent, 'Page 1 of 2');
		ui.control('search-next').fire('click');
		const older = ui.requests.shift();
		assert.equal(older.body.page, 2);
		ui.control('search-query').value = 'new';
		ui.control('search-project').value = 'other';
		ui.control('search-form').fire('submit');
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		ui.requests.shift().reject(new Error('failed filter'));
		await tick();
		await ui.resolveResults(older, { ...results, page: 2, items: [] });
		assert.deepEqual(ui.errors, ['failed page', 'failed filter']);
		assert.equal(ui.saved.page, 1);
		assert.equal(ui.saved.query, 'old');
		assert.equal(ui.control('search-query').value, 'old');
		assert.equal(ui.control('search-project').value, 'original');
		assert.equal(ui.rows.get('notes:1').querySelector().checked, true);
		const selection = ui.selectAll();
		assert.equal(selection.body.project_id, 'original');
		selection.resolve({ items: [note, other] });
		await tick();
		assert.equal(ui.control('search-selected').textContent, '2 selected');
		ui.control('search-form').fire('submit');
		await ui.resolveResults(ui.requests.shift(), { ...results, items: [other], total: 1, pages: 1 });
		assert.equal(ui.control('search-selected').textContent, '0 selected');
		assert.equal(ui.control('search-next').disabled, true);
	});
	it('keeps a partial selection intact during and after a failed Select All', async () => {
		const ui = new SearchUI();
		await ui.mount();
		ui.click('notes:1');
		const selection = ui.selectAll();
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		assert.equal(ui.rows.get('notes:2').querySelector().checked, false);
		selection.reject(new Error('offline'));
		await tick();
		assert.deepEqual(ui.errors, ['offline']);
		assert.equal(ui.control('search-select-all').indeterminate, true);
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		assert.equal(ui.rows.get('notes:2').querySelector().checked, false);
	});
	it('removes stale tickets, reconciles reentry and ignores late and duplicate creations', async () => {
		const ui = new SearchUI();
		await ui.mount();
		ui.click('notes:1');
		const selection = ui.selectAll();
		ui.live('deleted', '1').resolve(response(note, true));
		await tick();
		assert.equal(ui.control('search-selected').textContent, '0 selected');
		assert.equal(ui.rows.has('notes:1'), false);
		selection.resolve({ items: [note, other] });
		await tick();
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		ui.live('updated', '1').resolve(response(note));
		await tick();
		assert.equal(ui.control('search-total').textContent, '3 matching records');
		ui.live('updated', '1').resolve(response({ ...note, version: '2' }));
		await tick();
		assert.equal(ui.rows.has('notes:1'), true);
		assert.equal(ui.control('search-total').textContent, '4 matching records');
		ui.live('updated', '2').resolve(response({ ...other, version: '2' }));
		await tick();
		assert.equal(ui.control('search-selected').textContent, '0 selected');
		const created = { ...note, id: '3' };
		const late = ui.live('created', '3');
		ui.live('deleted', '3').resolve(response(created, true));
		await tick();
		late.resolve(response(created));
		await tick();
		assert.equal(ui.control('search-total').textContent, '4 matching records');
		assert.equal(ui.rows.has('notes:3'), false);
		for (let i = 0; i < 2; i++) {
			ui.live('created', '3').resolve(response(created));
			await tick();
		}
		assert.equal(ui.control('search-total').textContent, '5 matching records');
		assert.equal(ui.rows.size, 3);
	});
	it('keeps changed visible and concurrently removed off-page records out of Select All', async () => {
		const ui = new SearchUI();
		await ui.mount();
		const selection = ui.selectAll();
		const offPage = { ...note, id: '3' };
		const newer = { ...note, version: '2' };
		assert.equal(ui.live('deleted', '3'), undefined);
		selection.resolve({ items: [newer, other, offPage] });
		await tick();
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		assert.equal(ui.rows.get('notes:1').querySelector().checked, false);
		assert.deepEqual(ui.requests.map(request => request.body.id), ['1', '3']);
		ui.requests.shift().resolve(response(newer));
		ui.requests.shift().resolve(response(offPage, true));
		await tick();
		assert.equal(ui.control('search-total').textContent, '3 matching records');
		assert.equal(ui.control('search-selected').textContent, '1 selected');
		assert.equal(ui.rows.get('notes:1').querySelector().checked, false);
	});
	it('opens crawled page previews with the excerpt', async () => {
		const ui = new SearchUI();
		const page = { type: 'pages', _type: 'pages', id: 'page', excerpt: 'Read-only content' };
		await ui.mount({ ...results, items: [page] });
		ui.click('pages:page', true);
		assert.equal(ui.preview.text_content, page.excerpt);
		assert.equal(ui.preview.description, page.excerpt);
	});
});

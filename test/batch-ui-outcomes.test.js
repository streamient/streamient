import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { attachItemHtml } from '../modules/item_html.js';
import { load } from 'cheerio';

it('applies only authoritative successful outcomes, keeps failed selection including unloaded rows, and reports exact counts', () => {
	const checkboxes = [{ value: 'one', checked: true }, { value: 'two', checked: true }];
	const events = [];
	const successes = [];
	const errors = [];
	const context = vm.createContext({
		window: { dispatchEvent: event => events.push(event) },
		document: { querySelectorAll: selector => selector.includes(':checked') ? checkboxes.filter(cb => cb.checked) : checkboxes },
		CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
		showSuccess: message => successes.push(message), showError: message => errors.push(message),
	});
	const source = readFileSync(new URL('../public/js/batch.js', import.meta.url), 'utf8').replace('window.__sections.batch = { mount: mount, unmount: unmount };', 'window.testBatch = { applyBatchResult, getSelected };');
	vm.runInContext(source, context);
	const api = context.window.testBatch;
	const item = { _id: 'one', in_trash: true, updatedAt: '2026-10-17T00:00:00Z' };
	assert.equal(api.applyBatchResult({ deleted: 1, success_ids: ['one'], failed: [{ id: 'two', error: 'Conflict' }, { id: 'unloaded', error: 'Offline' }], outcomes: [{ event: 'note:deleted', item }] }, 'delete'), false);
	assert.equal(checkboxes[0].checked, false);
	assert.equal(checkboxes[1].checked, true);
	assert.deepEqual(Array.from(api.getSelected()).sort(), ['two', 'unloaded']);
	assert.equal(events[0].type, 'note:deleted');
	assert.equal(events[0].detail, item);
	assert.deepEqual(successes, []);
	assert.match(errors[0], /1 moved to trash/);
	assert.match(errors[0], /2 item\(s\) failed/);
	assert.equal(api.applyBatchResult({ copied: 0, success_ids: [], outcomes: [], failed: [{ id: 'two', error: 'Conflict' }] }, 'copy'), false);
	assert.equal(successes.length, 0);
});

it('renders escaped server fragments for each record type without executable user HTML', () => {
	for (const type of ['note', 'memory', 'email']) {
		const item = attachItemHtml(type, { _id: 'one', title: '<script>unsafe()</script>', subject: '<img src=x onerror=alert(1)>', text_content: 'Plain text', content: 'Memory', from: ['<b>sender</b>'], tags: ['<script>tag</script>'] });
		assert.match(item.html, new RegExp(type + '-item'));
		assert.match(item.html, /data-id="one"/);
		assert.doesNotMatch(item.html, /<script>|<img src=x|<b>sender/);
	}
});

it('renders memory excerpts as decoded plain text without changing rich content', () => {
	const content = '<p>First &amp; second</p><p>&lt;code&gt;<br>Next <strong>line</strong></p><script>unsafe()</script>';
	const item = attachItemHtml('memory', { _id: 'memory', title: 'Rich memory', content });
	const $ = load(item.html);
	assert.equal($('p').text(), 'First & second <code> Next line');
	assert.equal($('p code, p strong, script').length, 0);
	assert.equal(item.content, content);
});

it('reports complete failure counts and truncated retry details honestly', () => {
	const errors = [];
	const context = vm.createContext({ window: { dispatchEvent() {} }, document: { querySelectorAll: () => [] }, CustomEvent: class {}, showSuccess() {}, showError: (message) => errors.push(message) });
	const source = readFileSync(new URL('../public/js/batch.js', import.meta.url), 'utf8').replace('window.__sections.batch = { mount: mount, unmount: unmount };', 'window.testBatch = { applyBatchResult };');
	vm.runInContext(source, context);
	assert.equal(context.window.testBatch.applyBatchResult({ moved: 50, success_ids: [], outcomes: [], failed: [], failed_count: 1400, failures_truncated: true, warning_count: 2 }, 'move'), false);
	assert.match(errors[0], /1400 item\(s\) failed.*narrow the selection/);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /2 saved item\(s\) have Obsidian sync pending/);
});

function batchHarness(size = 1, type = 'notes') {
	const controls = {};
	const requests = [];
	const events = [];
	const rows = Array.from({ length: size }, (_, i) => {
		const row = { dataset: { updatedAt: '2026-01-02T03:04:05.123Z' } };
		return { value: String(i), closest: () => row, classList: { contains: () => true } };
	});
	const context = vm.createContext({
		window: { dispatchEvent: event => events.push(event), addEventListener() {}, removeEventListener() {} },
		document: {
			querySelectorAll: selector => selector.includes(':checked') ? rows.filter(cb => cb.checked) : rows,
			addEventListener() {}, removeEventListener() {},
			getElementById(id) {
				return controls[id] ||= { dataset: { type }, classList: { add() {}, remove() {} }, querySelector(selector) { return controls[selector] ||= { classList: this.classList }; }, setAttribute() {}, removeAttribute() {}, addEventListener(name, handler) { this[name] = handler; }, removeEventListener(name, handler) { if (this[name] === handler) delete this[name]; } };
			},
		},
		currentProjectId: 'source', URLSearchParams,
		CustomEvent: class {}, showSuccess() {}, showError: message => events.push(message),
		api: (method, path, data) => new Promise((resolve, reject) => requests.push({ method, path, data, resolve, reject })),
	});
	const source = readFileSync(new URL('../public/js/batch.js', import.meta.url), 'utf8').replace('window.__sections.batch = { mount: mount, unmount: unmount };', 'window.__sections.batch = window.testBatch = { mount, unmount, applyBatchResult, buildBatchBody, getSelected, onDocChange };');
	vm.runInContext(source, context);
	const ui = context.window.testBatch;
	ui.mount();
	return { controls, rows, requests, events, context, ui };
}

it('clears 1001 copied records and retries only known failures with their original versions', async () => {
	const { controls, rows, requests, ui } = batchHarness(1001);
	const all = controls['select-all-cb'];
	for (const failed of [[], [{ id: '1000', error: 'Conflict' }]]) {
		all.checked = true;
		const pending = all.change();
		requests.at(-1).resolve({ count: 1001 });
		await pending;
		const body = ui.buildBatchBody();
		assert.equal(body.visible_ids.length, 1000);
		assert.equal(body.ids.length, 1001);
		rows[1000].closest().dataset.updatedAt = '2026-02-02T03:04:05.123Z';
		ui.applyBatchResult({ copied: 1001 - failed.length, success_ids: body.visible_ids, failed }, 'copy');
		assert.deepEqual(Array.from(ui.getSelected()), failed.map(f => f.id));
		if (failed.length) assert.equal(ui.buildBatchBody().expected_updated_at['1000'], body.expected_updated_at['1000']);
	}
});

it('retains the clicked version across live replacement and ignores stale count and delete responses', async () => {
	const { controls, rows, requests, events, ui } = batchHarness();
	const all = controls['select-all-cb'];
	all.checked = true;
	const counting = all.change();
	const row = rows[0];
	row.checked = false;
	ui.onDocChange({ target: row });
	requests[0].resolve({ count: 15, selected_at: '2026-03-01T00:00:00Z', selection_token: 'old' });
	await counting;
	assert.equal(controls['#select-all-records-link'], undefined);
	row.checked = true;
	ui.onDocChange({ target: row });
	row.closest().dataset.updatedAt = '2026-02-02T03:04:05.123Z';
	const deleting = controls['batch-delete-btn'].click();
	assert.equal(requests[1].data.expected_updated_at['0'], '2026-01-02T03:04:05.123Z');
	ui.unmount();
	assert.equal(controls['select-all-cb'].change, undefined);
	delete controls['batch-delete-btn'];
	ui.mount();
	controls['batch-delete-btn'].disabled = true;
	row.checked = true;
	ui.onDocChange({ target: row });
	requests[1].resolve({ deleted: 0, failed: [{ id: 'old' }] });
	await deleting;
	assert.equal(controls['batch-delete-btn'].disabled, true);
	assert.deepEqual(Array.from(ui.getSelected()), ['0']);
	assert.deepEqual(events, []);
});

it('keeps select-all in its reviewed project and carries failed versions for unloaded rows', async () => {
	const { controls, requests, context, ui } = batchHarness();
	const all = controls['select-all-cb'];
	all.checked = true;
	const pending = all.change();
	const review = { count: 15, selected_at: '2026-03-01T00:00:00Z', selection_token: 'reviewed' };
	requests[0].resolve(review);
	await pending;
	controls['select-all-records-banner'].click({ target: { id: 'select-all-records-link' }, preventDefault() {} });
	assert.deepEqual(JSON.parse(JSON.stringify(ui.buildBatchBody())), { ...review, type: 'notes', all: true, visible_ids: ['0'], filterProject: 'source' });
	context.currentProjectId = 'changed';
	assert.throws(() => ui.buildBatchBody(), /Project changed/);
	context.currentProjectId = 'source';
	ui.applyBatchResult({ moved: 14, failed: [{ id: 'unloaded', expected_updated_at: '2026-01-01T00:00:00Z' }] }, 'move');
	assert.equal(ui.buildBatchBody().expected_updated_at.unloaded, '2026-01-01T00:00:00Z');
	assert.equal(ui.buildBatchBody().all, undefined);
});

it('requests the selected row beyond the first 1000, even with no socket updates', async () => {
	const { controls, rows, requests, ui } = batchHarness(1001);
	rows[1000].checked = true;
	ui.onDocChange({ target: rows[1000] });
	const pending = controls['batch-delete-btn'].click();
	assert.deepEqual(Array.from(requests[0].data.visible_ids), ['1000']);
	requests[0].resolve({ deleted: 1, failed: [] });
	await pending;
	assert.equal(ui.getSelected().length, 0);
});

it('requests explicit outcomes in bounded groups and retains failures from earlier groups', async () => {
	const { controls, requests, ui } = batchHarness(1001);
	const all = controls['select-all-cb'];
	all.checked = true;
	const counting = all.change();
	requests[0].resolve({ count: 1001 });
	await counting;
	const pending = controls['batch-delete-btn'].click();
	assert.equal(requests[1].data.ids.length, 1000);
	requests[1].resolve({ success_count: 999, failed: [{ id: '23', error: 'Conflict' }] });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(Array.from(requests[2].data.visible_ids), ['1000']);
	assert.deepEqual(Object.keys(requests[2].data.expected_updated_at), ['1000']);
	requests[2].resolve({ success_count: 1, failed: [] });
	await pending;
	assert.deepEqual(Array.from(ui.getSelected()), ['23']);
});

it('counts confirmed email deletions across explicit pages even as live rows disappear', async () => {
	const { controls, requests, rows, ui } = batchHarness(26, 'emails');
	const all = controls['select-all-cb'];
	all.checked = true;
	const counting = all.change();
	requests[0].resolve({ count: 26 });
	await counting;
	const pending = controls['batch-delete-btn'].click();
	assert.equal(controls['batch-delete-count'].textContent, '0 of 26 deleted');
	assert.equal(controls['batch-delete-meter'].max, 26);
	assert.equal(requests[1].data.ids.length, 25);
	rows.splice(1, 24);
	requests[1].resolve({ success_count: 24, failed: [{ id: '0', error: 'Conflict' }] });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(controls['batch-delete-count'].textContent, '24 of 26 deleted');
	assert.equal(controls['batch-delete-meter'].value, 24);
	assert.deepEqual(Object.keys(requests[2].data.expected_updated_at), ['25']);
	requests[2].resolve({ success_count: 1, failed: [] });
	await pending;
	assert.equal(controls['batch-delete-meter'].value, 25);
	assert.deepEqual(Array.from(ui.getSelected()), ['0']);
	assert.equal(all.disabled, false);
});

it('continues the reviewed email selection by cursor and reports confirmed progress on interruption', async () => {
	const { controls, requests, events } = batchHarness(1, 'emails');
	const all = controls['select-all-cb'];
	all.checked = true;
	const counting = all.change();
	requests[0].resolve({ count: 1500, selected_at: '2026-03-01T00:00:00Z', selection_token: 'reviewed' });
	await counting;
	controls['select-all-records-banner'].click({ target: { id: 'select-all-records-link' }, preventDefault() {} });
	const pending = controls['batch-delete-btn'].click();
	assert.equal(requests[1].data.paged, true);
	assert.equal(requests[1].data.cursor, undefined);
	requests[1].resolve({ success_count: 25, failed: [], next_cursor: 'next' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual({ ...requests[2].data }, { ...requests[1].data, cursor: 'next' });
	requests[2].reject(new Error('Gateway timeout'));
	await pending;
	assert.match(events.at(-1), /Confirmed 25 of 1500 deleted/);
	assert.equal(requests.length, 3);
});

it('keeps failed emails selected after two Back presses and the last batch finishing during the prompt', async () => {
	const source = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
	const { controls, requests, context, ui } = batchHarness(25, 'emails');
	const choice = Promise.withResolvers();
	const moves = [];
	let popstate;
	context.window.location = { search: '' };
	context.window.addEventListener = (name, fn) => { if (name === 'popstate') popstate = fn; };
	controls['page-content'] = { style: {} };
	Object.assign(context, {
		__currentRoute: '/emails', __spaIndex: 2, __navigation: null, AbortController,
		ROUTES: { '/dashboard': {}, '/memories': {}, '/notes': {} },
		isStreamientDemoMode: () => false, isSettingsPath: () => false, demoFetchOptions() {},
		confirmAction: () => choice.promise,
		history: { state: { spaIndex: 2 }, go: delta => moves.push(delta) },
		fetch() { moves.push('unexpected navigation'); },
	});
	vm.runInContext(source.slice(source.indexOf('async function navigateTo('), source.indexOf('// Global link interception')), context);
	const all = controls['select-all-cb'];
	all.checked = true;
	const counting = all.change();
	requests[0].resolve({ count: 25 });
	await counting;
	const deleting = controls['batch-delete-btn'].click();
	const link = context.navigateTo('/dashboard');
	const back = popstate({ state: context.history.state = { spaPath: '/memories', spaIndex: 1 } });
	await popstate({ state: context.history.state = { spaPath: '/notes', spaIndex: 0 } });
	requests[1].resolve({ success_count: 24, failed: [{ id: '0', error: 'Conflict' }] });
	await new Promise(resolve => setImmediate(resolve));
	choice.resolve(false);
	await Promise.all([deleting, link, back]);
	assert.equal(ui.confirmLeave, undefined);
	assert.deepEqual(moves, [2]);
	assert.deepEqual([...ui.getSelected()], ['0']);
});

it('pauses new pages until the user stays or stops, and releases the unload guard', async () => {
	for (const leave of [true, false]) {
		const { controls, requests, context, ui } = batchHarness(26, 'emails');
		let decide, unload;
		context.confirmAction = () => new Promise(resolve => { decide = resolve; });
		context.window.addEventListener = (name, fn) => { if (name === 'beforeunload') unload = fn; };
		context.window.removeEventListener = (name, fn) => { if (name === 'beforeunload' && fn === unload) unload = null; };
		const all = controls['select-all-cb'];
		all.checked = true;
		const counting = all.change();
		requests[0].resolve({ count: 26 });
		await counting;
		const pending = controls['batch-delete-btn'].click();
		let warned = false;
		unload({ preventDefault() { warned = true; } });
		assert.equal(warned, true);
		const choice = ui.confirmLeave();
		const back = ui.confirmLeave(true);
		assert.equal(await ui.confirmLeave(), false);
		requests[1].resolve({ success_count: 25, failed: [] });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(requests.length, 2);
		decide(leave);
		assert.equal(await choice, leave);
		assert.equal(await back, leave);
		if (!leave) requests[2].resolve({ success_count: 1, failed: [] });
		await pending;
		assert.equal(requests.length, leave ? 2 : 3);
		assert.equal(ui.confirmLeave, undefined);
		assert.equal(unload, null);
	}
});

it('retries only the rejected email page twice and cancels a pending wait on leave', async () => {
	for (const outcome of ['success', 'limit', 'leave']) {
		const { controls, requests, context, ui, events } = batchHarness(1, 'emails');
		let wake;
		context.setTimeout = (fn, delay) => { assert.equal(delay, 2000); wake = fn; return 1; };
		context.clearTimeout = () => { wake = null; };
		context.confirmAction = async () => true;
		const all = controls['select-all-cb'];
		all.checked = true;
		const counting = all.change();
		requests[0].resolve({ count: 1500, selected_at: '2026-03-01T00:00:00Z', selection_token: 'reviewed' });
		await counting;
		controls['select-all-records-banner'].click({ target: { id: 'select-all-records-link' }, preventDefault() {} });
		const pending = controls['batch-delete-btn'].click();
		for (let i = 1; i < 60; i++) {
			requests[i].resolve({ success_count: 25, failed: [], next_cursor: String(i) });
			await new Promise(resolve => setImmediate(resolve));
		}
		const limited = Object.assign(new Error('Rate limited'), { status: 429, retryAfter: '2' });
		for (let i = 60; i < 62; i++) {
			requests[i].reject(limited);
			await new Promise(resolve => setImmediate(resolve));
			assert.match(controls['batch-delete-count'].textContent, /1475 of 1500 deleted.*Retrying in 2s/);
			assert.equal(requests.length, i + 1);
			if (outcome === 'leave') {
				await ui.confirmLeave();
				assert.equal(wake, null);
				break;
			}
			wake();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(requests[i + 1].data, requests[60].data);
		}
		if (outcome === 'limit') requests[62].reject(limited);
		if (outcome === 'success') requests[62].resolve({ success_count: 25, failed: [], next_cursor: null });
		await pending;
		assert.equal(requests.length, outcome === 'leave' ? 61 : 63);
		if (outcome === 'limit') assert.match(events.at(-1), /Confirmed 1475 of 1500 deleted/);
		if (outcome === 'success') assert.equal(controls['batch-delete-meter'].value, 1500);
	}
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { load } from 'cheerio';
import pug from 'pug';
import { icon } from '../modules/icons.js';

const render = (view, locals) => load(pug.renderFile(new URL(`../views/ajax/${view}.pug`, import.meta.url).pathname, { icon, ...locals }));
const first = { _id: '507f1f77bcf86cd799439011', name: 'Inbox' };
const second = { _id: '507f1f77bcf86cd799439012', name: 'Archive' };
const domain = 'email.example.com';

test('renders the direct Import action for members and gives authorized roles the settings link', () => {
	const locals = { email_view_enabled: true, active_tenant: {}, projects: [first, second], emailForwardDomain: domain };
	for (const can_manage_restricted_settings of [false, true]) {
		const $ = render('section/emails', { ...locals, can_manage_restricted_settings });
		assert.equal($('#email-import-trigger[disabled][data-bs-target="#emailImportModal"]').text(), 'Import');
		assert.equal($('#emailImportModalLabel').text(), 'Import your emails');
		assert.equal($('#emailImportModal').attr('data-forward-domain'), domain);
		assert.ok($('#email-import-address').is('[readonly]'));
		assert.equal($('#email-import-copy').text(), 'Copy');
		assert.equal($('#email-import-settings').length, Number(can_manage_restricted_settings));
		if (can_manage_restricted_settings) assert.equal($('#email-import-settings').text(), 'Advanced settings');
	}

	for (const suppressed of [{ streamient_demo_mode: true }, { impersonating: true }, { active_tenant: null }, { projects: [] }, { emailForwardDomain: '' }]) {
		const $ = render('section/emails', { ...locals, ...suppressed });
		assert.equal($('button[data-bs-target="#emailImportModal"], #emailImportModal').length, 0);
		assert.equal($('#emails-list').length, 1);
	}
	const $ = render('list_empty_states');
	assert.equal($('#emails-empty-template').text(), 'No emails saved yet.');
});

test('uses the active project at open, handles clipboard failure, and closes before settings or navigation', async () => {
	const address = { value: '', focus() { this.focused = true; }, select() { this.selected = true; } };
	const name = { textContent: '' };
	const status = { textContent: '' };
	const trigger = { disabled: true };
	const copy = new EventTarget();
	const settings = new EventTarget();
	const fields = { '#email-import-address': address, '#email-import-project': name, '#email-import-status': status, '#email-import-copy': copy, '#email-import-settings': settings };
	const dialog = Object.assign(new EventTarget(), { dataset: { forwardDomain: domain }, querySelector: id => fields[id] });
	const calls = [];
	let active = first;
	let denied = true;
	const append = () => calls.push('attach');
	dialog.remove = () => calls.push('remove');
	const modal = { hide: () => calls.push('hide'), dispose: () => calls.push('dispose') };
	const window = Object.assign(new EventTarget(), {
		BsModal: { getInstance: () => modal },
		StreamientListItems: { create: () => ({ reset() {}, append() {}, destroy() {}, update() {}, remove() {} }) },
	});
	const document = {
		body: { append },
		getElementById: id => ({ emailImportModal: dialog, 'email-import-trigger': trigger, 'emails-list': {} })[id],
		querySelector: () => active && ({ dataset: { id: active._id }, querySelector: () => ({ textContent: active.name }) }),
	};
	const context = {
		window, document, currentProjectId: first._id,
		api: async () => ({ emails: [] }),
		showError: message => calls.push(message),
		openProjectSettingsModal: (id, tab) => calls.push([id, tab]),
		navigator: { clipboard: { async writeText(value) { if (denied) throw new Error('Denied'); calls.push(value); } } },
	};
	vm.runInNewContext(readFileSync(new URL('../public/js/emails.js', import.meta.url), 'utf8'), context);
	window.__sections.emails.mount();
	assert.deepEqual(calls, ['attach']);
	assert.equal(trigger.disabled, false);
	const open = () => dialog.dispatchEvent(new Event('show.bs.modal', { cancelable: true }));

	assert.equal(open(), true);
	assert.equal(address.value, `${first._id}@${domain}`);
	assert.equal(name.textContent, first.name);
	copy.dispatchEvent(new Event('click'));
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(address.focused && address.selected);
	assert.match(status.textContent, /Copy it manually/);

	context.currentProjectId = 'stale-project-id';
	assert.equal(open(), false);
	assert.equal(calls.at(-1), 'Select a project to import email.');

	window.dispatchEvent(new Event('search-project-changed'));
	assert.equal(calls.at(-1), 'hide');
	context.currentProjectId = second._id;
	active = second;
	assert.equal(open(), true);
	assert.equal(address.value, `${second._id}@${domain}`);
	assert.equal(name.textContent, second.name);
	assert.equal(status.textContent, '');
	denied = false;
	copy.dispatchEvent(new Event('click'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(calls.at(-1), `${second._id}@${domain}`);
	assert.equal(status.textContent, 'Address copied.');

	assert.equal(settings.dispatchEvent(new Event('click', { cancelable: true })), false);
	assert.deepEqual(calls.slice(-2), ['hide', [second._id, 'email']]);
	window.__sections.emails.unmount();
	assert.deepEqual(calls.slice(-3), ['hide', 'dispose', 'remove']);
});

test('keeps the extension guide next to Add URL outside the empty and populated list', () => {
	const $ = render('section/urls');
	const link = $('#new-url-btn').prev('a');
	assert.equal(link.text(), 'Browser extension');
	assert.ok(link.hasClass('small'));
	assert.equal(link.hasClass('btn'), false);
	assert.ok(link.parent().is('.d-flex.align-items-center'));
	assert.equal(link.attr('href'), 'https://docs.streamient.com/guide/browser-extension');
	assert.equal(link.attr('target'), '_blank');
	assert.equal(link.attr('rel'), 'noopener noreferrer');
	assert.ok(link.parent().is('.flex-wrap'));
	assert.equal($('#urls-empty-template').text(), 'No URLs saved yet.');
	$('#urls-list').append('<div class="url-item">Saved page</div>');
	assert.equal($('a[href="https://docs.streamient.com/guide/browser-extension"]').length, 1);
	assert.equal($('#urls-list a').length, 0);
});

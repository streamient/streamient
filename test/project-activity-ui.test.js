import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { load } from 'cheerio';
import pug from 'pug';
import { createDateFormatters } from '../modules/date_format.js';
import { icon } from '../modules/icons.js';

const render = (view, data) => load(pug.renderFile(new URL(`../views/ajax/${view}.pug`, import.meta.url).pathname, { icon, ...data }));
const formatters = createDateFormatters({ timezone: 'America/New_York', time_format: '24-hour' });
const project = { _id: 'project', name: 'Project', color: '#fff' };
const at = '2026-11-01T05:42:00.000Z';
const previous = { version: 1, title: 'Release date', content: 'Friday' };
const current = { version: 2, title: 'Release date', content: 'Tuesday' };
const record = { type: 'notes', id: 'note-1', title: 'Review', excerpt: '<img src=x onerror=alert(1)>', at };
const task = { title: 'Rollback test', stage: 'handoff', next_step: 'Restore the previous build' };
const decision = { id: 'decision:release:2', at, type: 'decision', action: 'changed', actor: 'Alex Morgan', version: 2, state: 'active', previous, current, supporting_record: record, next_task: task };
const renderFeed = (events, firstPage = true) => render('activity_list', { ...formatters, events, firstPage, project_id: project._id });

test('Activity precedes Memory Health and the locked state links to subscriptions', () => {
	const options = { projects: [project], counts: {}, activeProjectId: project._id, healthHref: () => '/memory-health', activityHref: (id) => '/activity?g=' + id };
	for (const activityLocked of [false, true]) {
		const $ = render('project_list', { ...options, activityLocked, memoryHealthCounts: activityLocked ? null : {} });
		const rows = $('.project-item-section');
		assert.equal(rows.eq(-2).find('a').attr('href'), '/activity?g=project');
		assert.equal(rows.eq(-2).find('.ti-lock').length, Number(activityLocked));
		assert.equal(rows.last().find('a').attr('href'), '/memory-health');
	}
	const $ = render('section/activity', { is_hosted: true });
	assert.equal($('[data-pa-locked] a').attr('href'), '/settings/subscription');
	assert.equal($('[data-pa-event]').length, 0);
	assert.ok($('[data-pa-locked]').is('[hidden]'));
});

test('renders a project-scoped comparison with accessible inline disclosures', () => {
	const $ = renderFeed([decision]);
	assert.equal($('[data-pa-event]').attr('data-pa-event'), 'project-decision%3Arelease%3A2');
	assert.equal($('.st-pa-heading').attr('aria-expanded'), 'true');
	assert.match($('.st-pa-heading').text(), /Alex Morgan changed Release date/);
	assert.equal($('.st-pa-heading time').text(), '01:42');
	assert.equal($('.st-pa-old').text(), 'Previous · v1Friday');
	assert.equal($('.st-pa-new').text(), 'Current · v2Tuesday');
	assert.equal($('.st-pa-reference').length, 2);
	assert.equal($('[data-pa-source]').attr('data-pa-source'), 'note-1');
	assert.equal($('[data-pa-source]').attr('data-pa-source-type'), 'notes');
	assert.equal($('[data-pa-source]').attr('data-source-at'), at);
	assert.equal($('.st-pa-link').last().text(), 'Restore the previous build');
	assert.equal($('.st-pa-inset').last().find('small').text(), 'Rollback test · Handoff');
	assert.match($('.st-pa-inset').text(), /<img src=x onerror=alert\(1\)>/);
	assert.equal($('img, script').length, 0);
	for (const button of $('button[aria-controls]')) {
		const panel = $('[id]').filter((_, panel) => $(panel).attr('id') === $(button).attr('aria-controls'));
		assert.equal(panel.length, 1);
		assert.equal(panel.is('[hidden]'), $(button).attr('aria-expanded') === 'false');
	}

	const older = renderFeed([{ ...decision, current: { ...current, title: 'Release deadline', tags: ['urgent'] }, supporting_record: { ...record, type: 'memory', via: 'checkpoint' } }], false);
	assert.equal(older('.st-pa-heading').attr('aria-expanded'), 'false');
	assert.equal(older('.st-pa-ref-label').first().text(), 'Related memory');
	assert.equal(older('[data-pa-source]').attr('data-pa-source-type'), 'memory');
	assert.match(older('.st-pa-old').text(), /Release date.*Tags: None/);
	assert.match(older('.st-pa-new').text(), /Release deadline.*Tags: urgent/);
});

test('a single comma tag stays distinct from two separate tags', () => {
	const $ = renderFeed([{ ...decision, previous: { ...previous, tags: ['QA, release'] }, current: { ...current, content: previous.content, tags: ['QA', 'release'] } }]);
	assert.match($('.st-pa-old').text(), /Tags: "QA, release"/);
	assert.match($('.st-pa-new').text(), /Tags: QA, release/);
});

test('Activity invalidates only matching evidence, including during a page load', async () => {
	const window = Object.assign(new EventTarget(), { __sections: {}, currentProjectId: 'project' });
	const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
	const source = (type, id) => {
		const row = { contains: () => false, remove() { this.removed = true; } };
		return { dataset: { paSourceType: type, paSource: id, sourceAt: at }, closest: () => row, row };
	};
	const note = source('notes', '1');
	const memory = source('memory', '1');
	const older = source('notes', '1');
	const other = source('notes', '2');
	const feed = { querySelectorAll: () => [note, memory, other], replaceChildren() {} };
	const root = { isConnected: true, querySelector: selector => selector === '[data-pa-feed]' ? feed : { setAttribute() {}, removeAttribute() {} }, addEventListener() {} };
	const document = { querySelector: selector => selector === '[data-project-activity]' ? root : null, createElement: () => ({ content: { querySelectorAll: () => [older], children: [] } }) };
	const page = Promise.withResolvers();
	vm.runInNewContext(readFileSync(new URL('../public/js/activity.js', import.meta.url), 'utf8'), {
		window, document, AbortController, URLSearchParams, CSS: { escape: String }, fetch: () => page.promise,
		demoFetchOptions() {}, handleDemoExpiredResponse() {}, isLoginRedirect() {}, StreamientDateFormat: { refresh() {} },
	});
	window.__sections.activity.mount();
	emit('note:updated', { _id: '1', updatedAt: at });
	emit('note:deleted', { _id: '1', updatedAt: '2020-01-01' });
	assert.ok(!note.row.removed);
	emit('item-modal-saved', { type: 'notes', id: '1' });
	assert.ok(note.row.removed && !memory.row.removed && !other.row.removed);
	page.resolve({ ok: true, json: async () => ({ project_id: 'project', html: '' }) });
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(older.row.removed);
	emit('memory:deleted', { _id: '1' });
	assert.ok(memory.row.removed);
	window.__sections.activity.unmount();
	emit('item-modal-deleted', { type: 'notes', id: '2' });
	assert.ok(!other.row.removed);
});

test('groups checkpoint snapshots and historical decisions by account-local day', () => {
	const historical = { ...decision, id: 'decision:release:1', action: 'created', current: previous, previous: null, actor: '', version: 1, state: 'superseded', superseded_by: 2, ended_by: 'Alex Morgan', ended_at: at, supporting_record: null, next_task: null, at: '2026-11-01T03:59:00.000Z' };
	const checkpoint = { type: 'checkpoint', id: 'checkpoint:release:3', at: '2026-11-01T03:59:59.000Z', version: 3, title: 'Release verification', stage: 'handoff', verified_work: '18 checks passed', references: ['Test report'], next_step: 'Run rollback' };
	const $ = renderFeed([decision, checkpoint, historical]);
	assert.deepEqual($('[data-pa-day]').map((_, row) => $(row).attr('data-pa-day')).get(), ['2026-11-01', '2026-10-31']);
	assert.equal($('[data-pa-day]').last().find('[data-pa-event]').length, 2);
	assert.match($('.st-pa-extra').text(), /Handoff · Checkpoint v3.*EvidenceTest report.*Next stepRun rollback/);
	assert.match($('[data-pa-event]').last().text(), /Release date was set.*Replaced by v2.*Original decision · v1.*Alex Morgan replaced this decision/);
	assert.equal($('.st-pa-reference').length, 2);

	const revoked = renderFeed([{ ...decision, action: 'revoked', current: null, state: 'revoked', supporting_record: null, next_task: null }]);
	assert.match(revoked('.st-pa-record').text(), /Previous · v1Friday.*Revoked · v2Decision revoked/);
	assert.doesNotMatch(revoked('.st-pa-record').text(), /Current/);
});

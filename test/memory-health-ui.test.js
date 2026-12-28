import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { load } from 'cheerio';
import pug from 'pug';
import { icon } from '../modules/icons.js';

const render = (view, data) => load(pug.renderFile(new URL(`../views/ajax/${view}.pug`, import.meta.url).pathname, { icon, ...data }));
const now = '2026-12-28T01:00:00.000Z';
const first = { id: 'left', type: 'decision', title: 'Current decision', author: 'Alex', source: 'Decision register', version: 2, date: now, content: 'Before', key: 'review' };
const second = { id: 'right', type: 'notes', title: 'Proposed change', author: 'Sam', source: '<script>alert(1)</script>', excerpt: '<img src=x onerror=alert(1)>', content: '<new text>', date: '2026-12-27T12:34:56.000Z' };
const issue = { id: 'issue', title: 'Two versions of a decision', type: 'conflict', status: 'open', revision: 3, explanation: 'The sources disagree.', records: [first, second], updatedAt: now };

test('puts Memory Health last in each project and locks it on Free', () => {
	const project = { _id: 'project', name: 'Project', color: '#fff' };
	const options = { projects: [project], counts: {}, activeProjectId: project._id, healthHref: (id) => '/memory-health?g=' + id };
	for (const [memoryHealthCounts, count] of [[{ project: 3 }, '3'], [{}, '0'], [null, '']]) {
		const $ = render('project_list', { ...options, memoryHealthCounts });
		const rows = $('.project-item-section');
		assert.equal(rows.eq(-2).find('.section-link').first().text(), 'Emails');
		assert.equal(rows.last().find('a').attr('href'), '/memory-health?g=project');
		assert.equal(rows.last().find('[data-memory-health-count]').text(), count);
		assert.equal(rows.last().find('a').attr('aria-label'), memoryHealthCounts ? 'Memory Health' : 'Memory Health, upgrade to Pro or Team');
	}
});

test('renders the same stable issue controls for list and item updates', () => {
	const $ = render('memory_health_list', { issues: [issue], canResolve: true });
	const item = render('memory_health_issue', { issue, canResolve: true });
	assert.equal($('[data-mh-id]').toString(), item('[data-mh-id]').toString());
	assert.equal($('[data-mh-id]').attr('data-mh-revision'), '3');
	assert.deepEqual($('[data-mh-source] summary').map((_, element) => $(element).text()).get(), [first.source, second.source]);
	assert.equal($('[data-mh-record]').first().attr('data-source-at'), second.date);
	assert.deepEqual($('blockquote').map((_, element) => $(element).text()).get(), [first.content, second.excerpt]);
	assert.equal($('time[datetime]').length, 2);
	assert.equal($('img, script').length, 0);
	assert.equal($('textarea[name="content"]').val(), second.content);
	assert.deepEqual($('[data-mh-action]').map((_, element) => $(element).attr('data-mh-action')).get(), ['dismiss', 'keep', 'scope', 'replace', 'proposal']);
	assert.equal($('[data-mh-toggle]').attr('aria-controls'), $('[data-mh-details]').attr('id'));
});

test('shows editable merge fields, restricted review, and historical decisions', () => {
	const duplicate = { ...issue, type: 'duplicate', records: [{ ...first, type: 'memory' }, second], suggestion: 'Merged text' };
	const review = render('memory_health_issue', { issue: duplicate, canResolve: true });
	assert.deepEqual(review('select[name="primary"] option').map((_, option) => review(option).val()).get(), ['0', '1']);
	assert.equal(review('textarea[name="content"]').val(), 'Merged text');
	const resolved = { ...issue, status: 'resolved', history: [{ action: 'replace', actor: 'Alex', at: now, reason: 'Approved change', previousContent: '<old version>', content: 'After', versions: ['2', now], decisionVersion: 3 }] };
	const previous = render('memory_health_issue', { issue: resolved, canResolve: false });
	assert.equal(previous('[data-mh-action]').length, 0);
	assert.match(previous('[data-mh-history]').text(), /Approved change.*Previous decision v2.*<old version>.*Approved decision v3/);
	assert.equal(previous('script').length, 0);
	const admin = render('memory_health_issue', { issue: resolved, canResolve: true });
	assert.equal(admin('[data-mh-action]').attr('data-mh-action'), 'undo');
});

test('review writes and socket changes share the stable item updater', () => {
	const source = readFileSync(new URL('../public/js/memory_health.js', import.meta.url), 'utf8');
	assert.match(source, /replaceWith\(candidate\)/);
	assert.match(source, /applyResult\(id, await fetchHealth/);
	assert.match(source, /applyResult\(id, data, request, true\)/);
	assert.match(source, /data\.issue\.revision < savedRevision/);
	assert.doesNotMatch(source, /navigateTo|location\.reload|page-content|\/ajax\/section\//);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decision } from '../model/decision.js';
import mongoose from '../model/mongoose.js';
import { searchDecisions } from '../modules/decision_search.js';
import { noHealth } from './helpers/no-health.js';

const project_id = new mongoose.Types.ObjectId();

function fixture(t) {
	noHealth(t);
	const choices = [
		['release-day', 'Release day', 'Release Wednesday'],
		['office', 'Office update', 'Move the desks on Tuesday.'],
		['support', 'Support hours', 'Support remains open every Monday.'],
	];
	t.mock.method(Decision, 'aggregate', async ([{ $match }, { $project }, { $sort }, { $facet }]) => {
		assert.equal($match.host_id, 'fixture');
		assert.deepEqual($match.project, project_id);
		assert.deepEqual($match.current, { $ne: null });
		assert.deepEqual($match['current.tags'], { $all: ['team'] });
		assert.equal($project.history, undefined);
		assert.deepEqual($sort, { updatedAt: -1, _id: -1 });
		const rows = choices.map(([key, title, content]) => ({ key, current: { title, content, tags: ['team'] }, _id: new mongoose.Types.ObjectId(), project: project_id, updatedAt: new Date(), version: 1 }));
		const matches = rows.filter(row => $match.$and.every(({ $or }) => $or.some(clause => {
			const [[path, { $regex, $options }]] = Object.entries(clause);
			return new RegExp($regex, $options).test(path.split('.').reduce((value, key) => value[key], row));
		})));
		const [{ $skip }, { $limit }] = $facet.rows;
		return [{ count: [{ total: matches.length }], rows: matches.slice($skip, $skip + $limit) }];
	});
	const search = (query, offset = 0) => searchDecisions('fixture', { project_id, query, tags: ['team'] }, offset, 1);
	return { choices, search };
}

test('project questions find the current choice even when the question mentions a previous value', async t => {
	const { search } = fixture(t);
	for (const query of ['release', 'release date', 'Why did the release date move and what remains open?', 'Why did the date move and what remains?', 'Why was the release moved to Tuesday?', 'When did the support hours change?']) {
		const { found, hits } = await search(query);
		assert.equal(found, 1, query);
		assert.equal(hits[0].document.decision_key, query.includes('support') ? 'support' : 'release-day', query);
	}
	for (const query of ['release Tuesday', 'Why did the billing date move?', 'Why was the release not moved?', 'Why did the release change colors?', 'Why was the .* moved?', 'Why did it move?']) {
		assert.equal((await search(query)).found, 0, query);
	}
});

test('a substring match in update does not mask a day', async t => {
	const { choices, search } = fixture(t);
	choices.push(['release-update', 'Release update', 'Use email']);
	assert.equal((await search('release date')).hits[0].document.decision_key, 'release-day');
});

test('topic fallback requires a project', async t => {
	const lookup = t.mock.method(Decision, 'aggregate', async () => []);
	assert.equal((await searchDecisions('fixture', { query: 'release date' }, 0, 1)).found, 0);
	assert.equal(lookup.mock.callCount(), 1);
});

test('literal decision matches keep precedence even past their last page', async t => {
	const { choices, search } = fixture(t);
	choices.push(['schedule', 'Release date', 'Set for Friday']);
	const first = await search('release date');
	assert.equal(first.found, 1);
	assert.equal(first.hits[0].document.decision_key, 'schedule');
	assert.deepEqual(await search('release date', 1), { found: 1, hits: [] });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mockTenantWork } from './helpers/tenant-work.js';
import { Email } from '../model/email.js';
import { Note } from '../model/note.js';
import router, { processBatch, resolveBatchIds } from '../routes/api.js';

test('explicit batch IDs use bounded pages and at most five concurrent operations with accurate failures', async () => {
	let active = 0;
	let peak = 0;
	const ids = Array.from({ length: 241 }, (_, n) => String(n));
	const pages = [];
	for await (const page of resolveBatchIds('host', 'notes', { ids: [...ids, '1'] })) pages.push(page);
	assert.deepEqual(pages.map((page) => page.length), [100, 100, 41]);
	const result = await processBatch('host', 'notes', { ids }, async (id) => {
		peak = Math.max(peak, ++active);
		await new Promise((resolve) => setImmediate(resolve));
		active--;
		if (id === '13') throw new Error('retry me');
		if (id === '14') return null;
		return { _id: id };
	});
	assert.equal(peak, 5);
	assert.equal(result.success_ids.length, 239);
	assert.deepEqual(result.failed.map(({ id }) => id).sort(), ['13', '14']);
});

const version = '2026-01-02T03:04:05.123Z';
const project = '0123456789abcdef01234567';

async function review(type = 'notes') {
	const handler = router.stack.find((layer) => layer.route?.path === '/batch/count').route.stack[0].handle;
	let data;
	await handler({ host_id: 'host', query: { type, project } }, { set() { return this; }, json(body) { data = body; } });
	return { ...data, all: true, filterProject: project };
}

test('ambiguous selectors and missing or malformed versions never start a write', async () => {
	let writes = 0;
	for (const body of [{ all: 'false' }, { all: 1 }, { all: {} }, { all: true, ids: [] }, { all: true, ids: ['a'] }, { all: true }, { ids: [] }, { ids: ['a'] }, { ids: ['a', 'b'], expected_updated_at: { a: version } }, { ids: ['a'], expected_updated_at: { a: 'bad' } }]) {
		await assert.rejects(processBatch('host', 'notes', body, () => { writes++; }, true), { status: 400 });
	}
	assert.equal(writes, 0);
	const result = await processBatch('host', 'notes', { all: false, ids: ['a'], expected_updated_at: { a: version } }, (id, expected) => {
		assert.equal(id, 'a');
		assert.equal(expected, version);
		return null;
	}, true);
	assert.equal(result.failed[0].expected_updated_at, version);
});

test('select-all signs the reviewed project, tenant, type, count and cutoff and rejects changed records', async (t) => {
	let count = 2;
	t.mock.method(Note, 'countDocuments', async (query) => {
		assert.equal(query.project, project);
		assert.equal(query.host_id, 'host');
		assert.equal(query.in_trash.$ne, true);
		assert.equal(query.createdAt.$lt, query.updatedAt.$lt);
		return count;
	});
	const body = await review();
	assert.equal(body.count, 2);
	for (const change of [{ count: 3 }, { filterProject: undefined }, { selected_at: version }, { selection_token: 'bad' }]) {
		await assert.rejects(processBatch('host', 'notes', { ...body, ...change }, assert.fail), { status: 400 });
	}
	await assert.rejects(processBatch('other', 'notes', body, assert.fail), { status: 400 });
	await assert.rejects(processBatch('host', 'urls', body, assert.fail), { status: 400 });
	count--;
	await assert.rejects(processBatch('host', 'notes', body, assert.fail), { status: 409 });
});

test('select-all keyset pages keep the reviewed cutoff, versions and ceiling when records change', async (t) => {
	let rows = Array.from({ length: 205 }, (_, n) => ({ _id: String(n + 1).padStart(4, '0'), updatedAt: new Date(version) }));
	const chain = (result) => ({ select() { return this; }, sort() { return this; }, limit(n) { assert.equal(n, 100); return this; }, lean: async () => result });
	t.mock.method(Note, 'countDocuments', async () => rows.length);
	const body = await review();
	t.mock.method(Note, 'findOne', () => chain(rows.at(-1)));
	t.mock.method(Note, 'find', (filter) => {
		assert.equal(filter.updatedAt.$lt.toISOString(), body.selected_at);
		assert.equal(filter.createdAt.$lt.toISOString(), body.selected_at);
		assert.equal(filter.project, project);
		return chain(rows.filter(({ _id, updatedAt }) => updatedAt < filter.updatedAt.$lt && _id <= filter._id.$lte && (!filter._id.$gt || _id > filter._id.$gt)).slice(0, 100));
	});
	const processed = [];
	const result = await processBatch('host', 'notes', { ...body, visible_ids: [] }, (id, expected) => {
		assert.equal(expected, version);
		processed.push(id);
		if (id === '0001') {
			rows[104].updatedAt = new Date(body.selected_at);
			rows.push({ _id: '9999', updatedAt: new Date(version) });
		}
		return { _id: id };
	});
	assert.equal(result.success_count, 204);
	assert.equal(result.failed_count, 1);
	assert.equal(result.failures_truncated, true);
	assert.equal(new Set(processed).size, 204);
	assert.equal(processed.includes('0105'), false);
	assert.equal(processed.includes('9999'), false);
});

test('a full visible page does not hide the only failure outside it', async () => {
	const ids = Array.from({ length: 1001 }, (_, i) => String(i));
	const result = await processBatch('host', 'notes', { ids, visible_ids: ids.slice(0, 1000) }, (id) => id === '1000' ? null : { _id: id });
	assert.equal(result.success_count, 1000);
	assert.equal(result.failed_count, 1);
	assert.equal(result.failures_truncated, false);
	assert.equal(result.failed[0].id, '1000');
});

test('copies keep content with fresh identities and pending indexing', async (t) => {
	const { copyBatchItem } = await import('../routes/api.js');
	const { Project } = await import('../model/project.js');
	const { Memory } = await import('../model/memory.js');
	const { Url } = await import('../model/url.js');
	const { Email } = await import('../model/email.js');
	const { mockTenantWork } = await import('./helpers/tenant-work.js');
	const restoreWork = mockTenantWork(); t.after(restoreWork);
	const projectFind = Project.findOneAndUpdate;
	t.after(() => { Project.findOneAndUpdate = projectFind; });
	Project.findOneAndUpdate = (filter) => ({ select() { return this; }, read() { return this; }, lean: async () => ({ _id: filter._id }) });
	const common = { _id: 'source-id', project: 'source-project', host_id: 'host', owner: 'old-owner', title: 'Copy me', content: '<p>content</p>', text_content: 'content', tags: ['tag'], is_indexed: true, git_source: { repo_id: 'foreign-repo', file_path: 'owned.md' }, git_commit: { sha: 'old' }, obsidian_source: { file_id: 'foreign-file' }, url: 'https://example.com', screenshot: '', subject: 'Mail subject', attachment_text_content: 'attachment text', message_id: 'old-message', references: ['other-message'], raw_hash: 'old-hash' };
	for (const [type, Model] of [['notes', Note], ['memories', Memory], ['urls', Url], ['emails', Email]]) {
		const findOne = Model.findOne;
		const create = Model.create;
		let payload;
		Model.findOne = () => ({ read() { return this; }, lean: async () => common });
		if (type === 'emails') Model.findOne = async () => null;
		Model.create = async (data) => { payload = Array.isArray(data) ? data[0] : data; const doc = { _id: `copy-${type}`, ...payload, updatedAt: new Date() }; return Array.isArray(data) ? [doc] : doc; };
		try {
			if (type === 'emails') {
				let reads = 0;
				Model.findOne = () => { if (reads++ === 0) return { read() { return this; }, lean: async () => common }; return Promise.resolve(null); };
			}
			const item = await copyBatchItem(type, 'new-owner', 'host', 'source-id', 'destination', { skipSideEffects: true });
			assert.equal(item._id, `copy-${type}`);
			assert.equal(payload.project, 'destination');
			assert.equal(payload.owner, 'new-owner');
			assert.equal(payload.is_indexed, false);
			for (const identity of ['_id', 'git_source', 'git_commit', 'obsidian_source', 'createdAt', 'updatedAt']) assert.equal(Object.hasOwn(payload, identity), false, `${type}:${identity}`);
			if (type === 'emails') { assert.equal(payload.message_id, ''); assert.equal(payload.raw_hash, ''); assert.deepEqual(payload.references, []); assert.equal(payload.attachment_text_content, 'attachment text'); }
		} finally { Model.findOne = findOne; Model.create = create; }
	}
});

test('large batches retain exact counts and bounded visible outcomes and failure details', async () => {
	const ids = Array.from({ length: 2300 }, (_, n) => String(n));
	let operations = 0;
	await assert.rejects(processBatch('host', 'notes', { ids }, async () => { operations++; }), /Batch limit is 1000/);
	assert.equal(operations, 0);
	const result = await processBatch('host', 'notes', { ids, visible_ids: ['0', '2299', '0'] }, async (id) => {
		if (Number(id) >= 1100) throw new Error('retry');
		return { _id: id, title: id };
	});
	assert.equal(result.success_count, 1100);
	assert.equal(result.failed_count, 1200);
	assert.equal(result.failures_truncated, true);
	assert.ok(result.failed.length <= 1000);
	assert.ok(result.failed.some(({ id }) => id === '2299'));
	assert.deepEqual(result.success_ids, ['0']);
	assert.equal(result.outcomes.length, 1);
});

test('batch move and delete put the original version in the atomic write filter', async (t) => {
	t.after(mockTenantWork());
	const { Project } = await import('../model/project.js');
	const { projectWork } = await import('../services/project_service.js');
	const query = (doc) => ({ select() { return this; }, lean: async () => doc });
	t.mock.method(Project, 'findOneAndUpdate', () => query({ _id: 'destination' }));
	t.mock.method(projectWork, 'acquire', async () => ({ publish: (write) => write(), release: async () => {} }));
	t.mock.method(Note, 'findOne', () => query({ _id: 'selected', project: 'source' }));
	const writes = [];
	t.mock.method(Note, 'findOneAndUpdate', async (filter) => { writes.push(filter); return null; });
	for (const action of ['move', 'delete']) {
		const handler = router.stack.find((layer) => layer.route?.path === '/batch/' + action).route.stack[0].handle;
		let result;
		const body = { type: 'notes', project: 'destination', ids: ['selected'], expected_updated_at: { selected: version } };
		await handler({ host_id: 'host', body, headers: {} }, { json(data) { result = data; } });
		assert.equal(result.success_count, 0);
		assert.equal(result.failed_count, 1);
		assert.equal(result.failed[0].expected_updated_at, version);
		assert.deepEqual(writes.pop(), { _id: 'selected', host_id: 'host', in_trash: { $ne: true }, updatedAt: new Date(version) });
	}
});

test('1,500 reviewed emails use 30 serial delete requests and advance past failed rows', async (t) => {
	const rows = Array.from({ length: 1500 }, (_, i) => ({ _id: String(i + 1).padStart(24, '0'), updatedAt: new Date(version) }));
	const chain = (docs) => ({ select() { return this; }, sort() { return this; }, limit(n) { assert.equal(n, 50); return chain(docs.slice(0, n)); }, lean: async () => docs });
	t.mock.method(Email, 'countDocuments', async () => rows.length);
	t.mock.method(Email, 'findOne', () => chain(rows.at(-1)));
	t.mock.method(Email, 'find', ({ _id }) => chain(rows.filter((row) => row._id <= _id.$lte && (!_id.$gt || row._id > _id.$gt))));
	const body = { ...await review('emails'), visible_ids: [], paged: true };
	const run = (selection, operation) => processBatch('host', 'emails', selection, operation, true, 'delete');
	let active = 0;
	let peak = 0;
	const seen = [];
	const remove = async (id, expected) => {
		assert.equal(expected, version);
		peak = Math.max(peak, ++active);
		await Promise.resolve();
		active--;
		seen.push(id);
		return id === rows[49]._id ? null : { _id: id };
	};
	for (let page = 1; page <= 30; page++) {
		const result = await run(body, remove);
		assert.equal(result.failed_count, page === 1 ? 1 : 0);
		assert.equal(result.success_count + result.failed_count, 50);
		assert.equal(result.next_cursor === null, page === 30);
		body.cursor = result.next_cursor;
		if (page === 1) {
			await assert.rejects(run({ ...body, cursor: body.cursor.replace('.1450.', '.1451.') }, assert.fail), { status: 400 });
			await assert.rejects(run({ ...body, paged: false }, assert.fail), { status: 400 });
			const missing = rows.splice(50);
			const final = await run(body, assert.fail);
			assert.equal(final.failed_count, 1450);
			assert.equal(final.next_cursor, null);
			rows.push(...missing);
		}
	}
	assert.deepEqual(seen, rows.map(({ _id }) => _id));
	assert.equal(peak, 1);
});

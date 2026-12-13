import assert from 'node:assert/strict';
import test from 'node:test';

import { ObsidianFile } from '../model/obsidian_file.js';
import { ObsidianBlob } from '../model/obsidian_blob.js';
import { MongoQueue } from '../modules/mongo_queue.js';
import { OBSIDIAN_EXTRACTION_QUEUE, recoverObsidianExtractions, processObsidianExtraction } from '../services/obsidian_sync_service.js';
import { mockActiveProject } from './helpers/active-project.js';
import { mockTenantWork } from './helpers/tenant-work.js';

const file = { _id: 'file', host_id: 'host', project: 'project', path: 'Plan.canvas', kind: 'canvas', blob: 'same-blob', in_trash: false, revision: 7, extraction_status: 'pending' };

function pendingFiles(t, rows) {
	t.mock.method(ObsidianFile, 'find', (filter) => {
		assert.equal(filter.in_trash, false);
		assert.deepEqual(filter.extraction_status.$in, ['pending', 'processing']);
		return { select() { return this; }, lean() { return this; }, cursor() { return rows; } };
	});
}

test('extraction recovery restores unowned jobs and leaves active jobs alone', async (t) => {
	const rows = [file, { ...file, _id: 'interrupted', extraction_status: 'processing' }, { ...file, _id: 'running' }, { ...file, _id: 'queued' }];
	const jobs = new Map([['running:7', { status: 'processing' }], ['queued:7', { status: 'pending' }], ['interrupted:7', { status: 'completed' }]]);
	pendingFiles(t, rows);
	t.mock.method(MongoQueue, 'getJob', async (key, { queue }) => {
		assert.equal(queue, OBSIDIAN_EXTRACTION_QUEUE);
		return jobs.get(key);
	});
	const add = t.mock.method(MongoQueue, 'add', async (queue, data, options) => {
		assert.equal(queue, OBSIDIAN_EXTRACTION_QUEUE);
		assert.equal(data.host_id, file.host_id);
		assert.equal(data.revision, 7);
		assert.equal(options.dedupKey, `${data.file_id}:7`);
		assert.equal(options.requeueCompleted, true);
		jobs.set(options.dedupKey, { status: 'pending' });
	});
	await recoverObsidianExtractions();
	await recoverObsidianExtractions();
	assert.deepEqual(add.mock.calls.map(({ arguments: args }) => args[1].file_id), ['file', 'interrupted']);
});

test('queue failures stay recoverable and cannot overwrite another revision or a completed job', async (t) => {
	pendingFiles(t, [file]);
	t.mock.method(MongoQueue, 'getJob', async () => null);
	t.mock.method(MongoQueue, 'add', async () => { throw new Error('Queue offline'); });
	const update = t.mock.method(ObsidianFile, 'updateOne', async () => ({ matchedCount: 0 }));
	await recoverObsidianExtractions();
	const [filter, { $set }] = update.mock.calls[0].arguments;
	assert.deepEqual(filter, { _id: 'file', host_id: 'host', revision: 7, blob: 'same-blob', in_trash: false, extraction_status: 'pending' });
	assert.equal($set.extraction_status, 'pending');
	assert.equal($set.extraction_error, 'Queue offline');
});

for (const fail of [false, true]) test(`a late extraction ${fail ? 'failure' : 'result'} cannot overwrite a same-blob rename`, async (t) => {
	t.after(mockTenantWork());
	t.after(mockActiveProject());
	const writes = [];
	t.mock.method(ObsidianFile, 'findOne', (filter) => {
		assert.equal(filter.revision, 7);
		return { lean: async () => ({ ...file }) };
	});
	t.mock.method(ObsidianBlob, 'findOne', () => ({ lean: async () => fail ? null : { chunks: [] } }));
	t.mock.method(ObsidianFile, 'updateOne', async (filter, update, opts) => {
		assert.equal(opts.session, 'session');
		assert.equal(filter.revision, 7);
		assert.equal(filter.in_trash, false);
		assert.equal(filter.blob, file.blob);
		writes.push(update.$set.extraction_status);
		return { matchedCount: writes.length === 1 ? 1 : 0 };
	});
	const job = { data: { revision: 7 }, withOwnership: (callback) => callback('session') };
	const result = processObsidianExtraction('file', 'host', job);
	if (fail) await assert.rejects(result, /blob not found/);
	else assert.equal(await result, null);
	assert.deepEqual(writes, ['processing', fail ? 'failed' : 'complete']);
});

test('a legacy extraction retry targets only the revision encoded for that file', async (t) => {
	t.after(mockTenantWork());
	const lookup = t.mock.method(ObsidianFile, 'findOne', () => ({ lean: async () => null }));
	await processObsidianExtraction('file', 'host', { data: {}, dedupKey: 'another:4' });
	await processObsidianExtraction('file', 'host', { data: {}, dedupKey: 'file:4' });
	assert.equal(lookup.mock.callCount(), 1);
	assert.equal(lookup.mock.calls[0].arguments[0].revision, 4);
});

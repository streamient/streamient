import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { NoteImportUpload } from '../model/note_import_upload.js';
import { ObsidianUpload } from '../model/obsidian_upload.js';
import { Project } from '../model/project.js';
import { User } from '../model/user.js';
import { MongoQueue } from '../modules/mongo_queue.js';
import { cancelUpload as cancelImport, completeUpload as completeImport, createUpload as createImport } from '../services/note_import_service.js';
import { cancelUpload as cancelObsidian, createUpload as createObsidian } from '../services/obsidian_blob_service.js';

test('admission transactions limit concurrent creations and failed import retries', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	const dbName = 'streamient_upload_capacity_test_' + crypto.randomUUID().replaceAll('-', '');
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName });
	const oldAdapter = config.socketIO.adapter;
	config.socketIO.adapter = 'memory';
	t.after(async () => { config.socketIO.adapter = oldAdapter; await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const host = 'upload-capacity';
	const user = await User.create({ name: 'Upload capacity test', email: 'uploads@example.test', password: 'test-only-password', host_id: host });
	const project = await Project.create({ name: 'Imports', host_id: host, owner: user._id });
	const otherProject = await Project.create({ name: 'Other imports', host_id: 'another-host', owner: user._id });
	await NoteImportUpload.init();
	await ObsidianUpload.init();
	const create = (projectId = project._id, hostId = host) => createImport(user._id, hostId, { project_id: projectId, file_name: 'empty.txt', upload_length: 0 });
	const createBlob = () => createObsidian(user._id, host, { connection_id: project._id, path: 'empty.md', upload_length: 0, sha256: '0'.repeat(64) });
	const count = (results) => {
		assert.equal(results.filter((result) => result.status === 'fulfilled').length, 4);
		assert.deepEqual(results.filter((result) => result.status === 'rejected').map((result) => result.reason.code), Array(4).fill('active_upload_limit'));
		return results.find((result) => result.status === 'fulfilled').value.id;
	};

	const importToCancel = count(await Promise.allSettled(Array.from({ length: 8 }, () => create())));
	const blobToCancel = count(await Promise.allSettled(Array.from({ length: 8 }, () => createBlob())));
	await cancelObsidian(user._id, host, blobToCancel);
	assert.equal((await createBlob()).state, 'uploading');
	assert.equal((await create(otherProject._id, 'another-host')).state, 'uploading');
	assert.equal(await NoteImportUpload.collection.countDocuments({ host_id: host }), 4);
	assert.equal(await ObsidianUpload.collection.countDocuments({ host_id: host, state: 'uploading' }), 4);

	const failedUpload = await NoteImportUpload.create({ host_id: host, user: user._id, project: project._id, original_name: 'retry.txt', total_bytes: 0, state: 'failed', queue_attempt: 3, expires_at: new Date(Date.now() + 60000) });
	const enqueue = t.mock.method(MongoQueue, 'add', async () => {});
	await assert.rejects(completeImport(user._id, host, failedUpload._id), { code: 'active_upload_limit' });
	const failed = await NoteImportUpload.collection.findOne({ _id: failedUpload._id });
	assert.equal(failed.state, 'failed');
	assert.equal(failed.queue_attempt, 3);
	assert.equal(enqueue.mock.callCount(), 0);

	await cancelImport(user._id, host, importToCancel);
	const resumed = await completeImport(user._id, host, failedUpload._id);
	assert.equal(resumed.state, 'processing');
	assert.equal(enqueue.mock.callCount(), 1);
	await assert.rejects(create(), { code: 'active_upload_limit' });
});

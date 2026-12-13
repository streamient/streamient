import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { batchPermanentDelete, listTrash, permanentDelete } from '../services/trash_service.js';

test('permanent deletion checks the displayed version and commits the whole selection', { skip: process.env.STREAMIENT_FENCE_INTEGRATION !== '1' }, async (t) => {
	const dbName = 'streamient_trash_test_' + randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.name, dbName);
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	config.socketIO.adapter = 'memory';
	await Promise.all([Note.init(), Memory.init(), TrashCleanup.init()]);
	const host_id = 'signoff';
	const source = { host_id, project: new mongoose.Types.ObjectId(), owner: new mongoose.Types.ObjectId(), title: 'Original', in_trash: true, trashed_at: new Date(1001) };
	const note = await Note.create(source);
	const memory = await Memory.create({ ...source, content: 'Keep me' });
	const removed = [];
	const deps = {
		listTrashDocuments: async () => ({ found: 1, hits: [{ document: { source_id: String(note._id), title: 'Original', trashed_at: 1 } }] }),
		removeGraphLinks: async (_, ids) => removed.push(...ids),
		bulkRemoveDocuments: async () => {},
	};
	const list = async () => (await listTrash(host_id, { type: 'notes' }, deps)).items[0];
	const selected = await list();
	assert.equal(selected.trashed_at, source.trashed_at.toISOString());
	const old = { type: 'notes', id: selected.id, trashed_at: selected.trashed_at, updatedAt: selected.updatedAt };
	const first = { type: 'memories', id: String(memory._id), trashed_at: selected.trashed_at, updatedAt: memory.updatedAt.toISOString() };
	await Note.updateOne({ _id: note._id }, { in_trash: false, trashed_at: null, title: 'Edited' });
	await Note.updateOne({ _id: note._id }, { in_trash: true, trashed_at: new Date(1002) });
	await assert.rejects(permanentDelete(host_id, old.type, old.id, old, deps), { status: 409 });
	await assert.rejects(batchPermanentDelete(host_id, [old], deps), { status: 409 });
	await assert.rejects(batchPermanentDelete(host_id, [first, { ...old, type: 'invalid' }], deps), { status: 400 });
	await assert.rejects(batchPermanentDelete(host_id, [first, old], deps), { status: 409 });
	await assert.rejects(batchPermanentDelete(host_id, [first, { ...old, type: 'urls' }], deps), { status: 400 });
	// A sync client may reuse the previous device timestamp after a restore.
	await Note.updateOne({ _id: note._id }, { trashed_at: source.trashed_at, updatedAt: new Date(note.updatedAt.getTime() + 10) }, { timestamps: false });
	await assert.rejects(batchPermanentDelete(host_id, [first, old], deps), { status: 409 });
	assert.equal(await Memory.countDocuments(), 1);
	assert.equal(await Note.countDocuments(), 1);
	assert.equal(await TrashCleanup.countDocuments(), 0);
	assert.deepEqual(removed, []);
	const current = await list();
	assert.equal(current.title, 'Edited');
	assert.equal(current.trashed_at, old.trashed_at);
	assert.notEqual(current.updatedAt, old.updatedAt);
	const selection = [first, { ...old, updatedAt: current.updatedAt }];
	const results = await batchPermanentDelete(host_id, selection, deps);
	assert.deepEqual(results.map(row => row.deleted), [true, true]);
	assert.equal(await Note.countDocuments() + await Memory.countDocuments(), 0);
	assert.deepEqual(removed, [first.id, old.id]);
	assert.equal(await TrashCleanup.countDocuments(), 0);
	assert.ok((await batchPermanentDelete(host_id, selection, deps)).every(row => row.missing));
});

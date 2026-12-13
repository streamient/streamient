import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { getChanges, reconcileRecords } from '../services/mobile_service.js';

test('mobile pages Git arrivals alongside edits and reconciles a permanent deletion', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1' }, async (t) => {
	const dbName = 'streamient_mobile_sync_test_' + new mongoose.Types.ObjectId();
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.name, dbName);
	t.after(async () => {
		await mongoose.connection.dropDatabase();
		await mongoose.disconnect();
	});
	await Promise.all([Note.init(), Memory.init()]);
	const host = 'mobile-fixture';
	const project = new mongoose.Types.ObjectId();
	const base = { host_id: host, project, owner: new mongoose.Types.ObjectId(), title: 'Historical', updatedAt: new Date('2020-01-01') };
	const imported = new Date('2026-01-02');
	const { insertedId: note } = await Note.collection.insertOne({ ...base, git_imported_at: imported });
	const { insertedId: memory } = await Memory.collection.insertOne({ ...base, git_imported_at: imported });
	const { insertedId: edited } = await Note.collection.insertOne({ ...base, git_imported_at: imported, updatedAt: new Date('2026-01-03'), in_trash: true });
	const { insertedId: ordinary } = await Note.collection.insertOne({ ...base, updatedAt: new Date('2026-01-04') });
	const options = { limit: 1, projectId: String(project), cursor: Buffer.from(JSON.stringify({ updated_at: '2026-01-01T00:00:00Z', id: String(note) })).toString('base64url') };
	const keys = ['notes:' + note, 'memories:' + memory, 'notes:' + edited, 'notes:' + ordinary];
	for (const [index, key] of keys.entries()) {
		const page = await getChanges(host, options);
		assert.equal(page.changes.length, 1);
		assert.equal(page.changes[0].key, key);
		assert.equal(page.changes[0].action, index === 2 ? 'delete' : 'upsert');
		if (index < 2) assert.equal(page.changes[0].record.updated_at, base.updatedAt.toISOString());
		assert.equal(page.has_more, index < 3);
		options.cursor = page.next_cursor;
	}
	assert.deepEqual((await getChanges(host, options)).changes, []);
	await Note.deleteOne({ _id: note });
	assert.deepEqual((await reconcileRecords(host, options.projectId, keys)).missing, [keys[0], keys[2]]);
});

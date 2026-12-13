import assert from 'node:assert/strict';
import test, { mock, afterEach } from 'node:test';

import { ObsidianBlob } from '../model/obsidian_blob.js';
import { ObsidianChange } from '../model/obsidian_change.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import { ObsidianRevision } from '../model/obsidian_revision.js';
import { ObsidianUpload } from '../model/obsidian_upload.js';
import mongoose from '../model/mongoose.js';
import { __test as syncTest } from '../services/obsidian_sync_service.js';

afterEach(() => mock.restoreAll());

function mockQuery(value) {
	return { lean: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } };
}

test('a conditional file write publishes one revision and rejects the losing writer', async () => {
	const persisted = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', kind: 'image', size: 1, revision: 1, blob: 'old', sha256: 'old', modified_at: new Date(1000), last_source: 'obsidian', last_device_id: '', in_trash: false, trashed_at: null };
	mock.method(ObsidianRevision, 'create', async (data) => data);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianChange, 'create', async (data) => data);
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update) => {
		if (filter.revision !== persisted.revision) return null;
		Object.assign(persisted, update.$set);
		return { ...persisted };
	});
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(undefined));

	const connection = () => ({ _id: 'conn', host_id: 'host', project: 'project', storage_bytes: 1, owner: 'owner' });
	const fileA = { ...structuredClone(persisted) };
	const fileB = { ...structuredClone(persisted) };
	const winner = await syncTest.commitFile(connection(), fileA, 'update', { blob: { _id: 'A', sha256: 'A', total_bytes: 1 }, modifiedAt: new Date(2000), source: 'obsidian', operationId: 'A' });
	assert.equal(winner.file.revision, 2);
	assert.equal(persisted.blob, 'A');

	await assert.rejects(
		syncTest.commitFile(connection(), fileB, 'update', { blob: { _id: 'B', sha256: 'B', total_bytes: 1 }, modifiedAt: new Date(2000), source: 'obsidian', operationId: 'B' }),
		/revision changed concurrently/,
	);
	assert.equal(persisted.blob, 'A');
	assert.equal(persisted.revision, 2);
});

test('a mutation whose file was committed concurrently reloads and preserves the loser as a conflict', async () => {
	const persisted = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', kind: 'image', size: 1, revision: 2, blob: 'winner', sha256: 'winner', modified_at: new Date(Date.now() - 60_000), last_source: 'obsidian', last_device_id: '', in_trash: false, trashed_at: null };
	let sequence = 0;
	let finds = 0;
	let revisions = 0;
	const changes = [];
	mock.method(ObsidianChange, 'findOne', () => mockQuery(null));
	mock.method(ObsidianChange, 'create', async (data) => { changes.push(data); return data; });
	mock.method(ObsidianConnection, 'findOneAndUpdate', async (_filter, update) => ({ sequence: sequence += update.$inc.sequence }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ modifiedCount: 1 }));
	mock.method(ObsidianFile, 'findOne', () => { finds++; return mockQuery({ ...structuredClone(persisted), revision: finds === 1 ? 1 : persisted.revision }); });
	mock.method(ObsidianFile, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianRevision, 'create', async (data) => ({ _id: `rev-${++revisions}`, ...data }));
	mock.method(ObsidianUpload, 'findOne', () => ({ lean: async () => ({ blob: 'blob-id', mime_type: 'text/markdown' }) }));
	mock.method(ObsidianBlob, 'findOne', () => ({ _id: 'blob-id', sha256: 'loser-sha', total_bytes: 5, lean: async () => ({ _id: 'blob-id', sha256: 'loser-sha', total_bytes: 5 }), toObject: () => ({ _id: 'blob-id', sha256: 'loser-sha', total_bytes: 5 }) }));
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => ({ _id: 'blob-id', sha256: 'loser-sha', total_bytes: 5 }));
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(undefined));

	const connection = { _id: 'conn', host_id: 'host', project: 'project', owner: 'owner', sequence: 0, storage_bytes: 1 };
	const result = await syncTest.applyMutation(connection, 'user', { operation_id: 'op', operation: 'update', file_id: 'file', path: 'a.png', base_revision: 1, upload_id: 'u', modified_at: new Date(Date.now() - 120_000), device_id: 'device' });

	assert.equal(finds, 2, 'the loser reloads the file after losing the conditional write');
	assert.equal(result.accepted, false);
	assert.equal(result.conflict, true);
	assert.equal(persisted.revision, 2);
	assert.equal(persisted.blob, 'winner');
	assert.ok(result.change.losing_revision_id, 'the losing bytes are preserved as a recoverable revision');
});

test('sequence allocation and change insert share one write transaction with no observable gap', async () => {
	let sequence = 0;
	const sessions = [];
	const changes = [];
	mock.method(mongoose.connection, 'transaction', async (callback) => callback('tx-session'));
	mock.method(ObsidianConnection, 'findOneAndUpdate', async (_filter, update, options) => { sessions.push(options?.session); return { sequence: sequence += update.$inc.sequence }; });
	mock.method(ObsidianChange, 'create', async (data, options) => { assert.equal(Array.isArray(data), true); sessions.push(options?.session); changes.push(data[0]); return data; });

	const connection = { _id: 'conn', host_id: 'host' };
	const file = { _id: 'file', path: 'a.png', revision: 1, sha256: 'sha', modified_at: new Date(), last_source: 'obsidian', last_device_id: '' };
	await syncTest.recordChange(connection, file, 'update', { operationId: 'A' });
	await syncTest.recordChange(connection, file, 'update', { operationId: 'B' });

	assert.deepEqual(changes.map((change) => change.sequence), [1, 2]);
	assert.equal(sessions.length, 4);
	assert.ok(sessions.every((session) => session === 'tx-session'), 'allocation and insert run in the same transaction');
});

test('recordChange reuses a provided session instead of nesting a transaction', async () => {
	let nested = 0;
	mock.method(mongoose.connection, 'transaction', async () => { nested++; });
	mock.method(ObsidianConnection, 'findOneAndUpdate', async (_filter, update, options) => ({ sequence: 7 }));
	mock.method(ObsidianChange, 'create', async (data, options) => data);

	const connection = { _id: 'conn', host_id: 'host' };
	const file = { _id: 'file', path: 'a.png', revision: 1, sha256: 'sha', modified_at: new Date(), last_source: 'obsidian', last_device_id: '' };
	const change = await syncTest.recordChange(connection, file, 'update', { operationId: 'A' }, 'existing-session');

	assert.equal(change.sequence, 7);
	assert.equal(nested, 0);
});

test('commitFileAtomic retries a lost revision and applies the storage delta once', async () => {
	const persisted = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', kind: 'image', size: 1, revision: 1, blob: 'old', sha256: 'old', modified_at: new Date(1000), last_source: 'obsidian', last_device_id: '', in_trash: false, trashed_at: null };
	let publishCalls = 0;
	mock.method(ObsidianRevision, 'create', async (data) => data);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianChange, 'create', async (data) => data);
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update) => {
		if (update.$inc) return { ...persisted };
		publishCalls++;
		if (publishCalls === 1) return null;
		Object.assign(persisted, update.$set);
		return { ...persisted };
	});
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(undefined));

	const connection = ObsidianConnection.hydrate({ _id: new mongoose.Types.ObjectId(), host_id: 'host', storage_bytes: 100, sequence: 0 });
	const file = { ...structuredClone(persisted) };
	const result = await syncTest.commitFileAtomic(connection, file, 'update', { blob: { _id: 'A', sha256: 'A', total_bytes: 5 }, modifiedAt: new Date(2000), source: 'obsidian', operationId: 'A' });

	assert.equal(publishCalls, 2, 'one aborted publication plus one committed retry');
	assert.equal(result.file.revision, 2);
	assert.equal(persisted.blob, 'A');
	assert.equal(connection.storage_bytes, 104, 'storage delta applied exactly once across the retry');
	assert.equal(connection.isModified('storage_bytes'), false, 'device saves cannot overwrite the atomic charge');
	assert.equal(connection.isModified('sequence'), false, 'device saves cannot overwrite the atomic cursor');
});

test('commitFileAtomic defers socket events to the committed attempt buffer', async () => {
	const persisted = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', kind: 'image', size: 1, revision: 1, blob: 'old', sha256: 'old', modified_at: new Date(1000), last_source: 'obsidian', last_device_id: '', in_trash: false, trashed_at: null };
	let commitBuffer = null;
	let publishCalls = 0;
	mock.method(ObsidianRevision, 'create', async (data) => data);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianChange, 'create', async (data) => { commitBuffer = syncTest.emitBuffer.getStore(); return data; });
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update) => {
		if (update.$inc) return { ...persisted };
		publishCalls++;
		if (publishCalls === 1) return null;
		Object.assign(persisted, update.$set);
		return { ...persisted };
	});
	mock.method(mongoose.connection, 'transaction', async (callback) => callback(undefined));

	const connection = { _id: 'conn', host_id: 'host', project: 'project', storage_bytes: 100, owner: 'owner' };
	await syncTest.commitFileAtomic(connection, { ...structuredClone(persisted) }, 'update', { blob: { _id: 'A', sha256: 'A', total_bytes: 5 }, modifiedAt: new Date(2000), source: 'obsidian', operationId: 'A' });

	assert.equal(publishCalls, 2);
	assert.ok(commitBuffer, 'the committed attempt buffered its events');
	assert.equal(commitBuffer.length, 2, 'file-changed and counts:refresh were deferred to the buffer');
});

test('commit-phase transaction retry discards the aborted attempt socket buffer', async () => {
	const file = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', kind: 'image', size: 1, revision: 1, blob: 'old', sha256: 'old', modified_at: new Date(1000), in_trash: false };
	const buffers = [];
	let phantomFlushes = 0;
	mock.method(ObsidianRevision, 'create', async (data) => data);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async () => ({ matchedCount: 1 }));
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianFile, 'findOneAndUpdate', async (_filter, update) => ({ ...file, ...update.$set }));
	mock.method(ObsidianChange, 'create', async (data) => {
		buffers.push(syncTest.emitBuffer.getStore());
		return data;
	});
	mock.method(mongoose.connection, 'transaction', async (callback) => {
		await callback('aborted-session');
		const phantom = { event: 'aborted-event', payload: {} };
		Object.defineProperty(phantom, 'hostId', { get() { phantomFlushes++; return 'host'; } });
		buffers[0].push(phantom);
		return callback('committed-session');
	});
	const result = await syncTest.commitFileAtomic({ _id: 'conn', host_id: 'host', project: 'project', storage_bytes: 1 }, file, 'update', { blob: { _id: 'new', sha256: 'new', total_bytes: 1 }, modifiedAt: new Date(2000), source: 'obsidian', operationId: 'op' });
	assert.equal(buffers.length, 2);
	assert.notEqual(buffers[0], buffers[1]);
	assert.equal(phantomFlushes, 0);
	assert.equal(result.file.revision, 2);
});

test('buffered socket events are deferred to an active attempt buffer', async () => {
	const buffer = [];
	await syncTest.emitBuffer.run(buffer, async () => {
		syncTest.bufferedEmit('host', 'obsidian:file-changed', { id: 1 });
		syncTest.bufferedEmit('host', 'counts:refresh', { project: 'p' });
	});
	assert.equal(buffer.length, 2);
	assert.deepEqual(buffer[0], { hostId: 'host', event: 'obsidian:file-changed', payload: { id: 1 } });
	assert.deepEqual(buffer[1], { hostId: 'host', event: 'counts:refresh', payload: { project: 'p' } });
});

test('the storage limit fences positive deltas on the connection write and permits shrinking a full vault', async () => {
	const { default: config } = await import('../config.js');
	const cap = config.obsidian.maxVaultBytes;
	config.obsidian.maxVaultBytes = 100;
	const session = {};
	const file = { _id: 'file', connection: 'conn', host_id: 'host', path: 'a.png', size: 5, revision: 1, blob: 'old', sha256: 'old' };
	const connection = { _id: 'conn', host_id: 'host', storage_bytes: 0 };
	const publish = async (callback) => callback(session);
	mock.method(ObsidianRevision, 'create', async (data) => data);
	mock.method(ObsidianBlob, 'findOneAndUpdate', async () => null);
	mock.method(ObsidianFile, 'findOneAndUpdate', async (_, update, opts) => {
		assert.equal(opts.session, session);
		return { ...file, ...update.$set };
	});
	const change = mock.method(ObsidianChange, 'create', async (data) => data);
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async (filter, update, opts) => {
		assert.equal(opts.session, session);
		if (update.$inc.storage_bytes > 0) {
			assert.deepEqual(filter.storage_bytes, { $lte: 96 });
			return { matchedCount: 0 };
		}
		assert.equal(filter.storage_bytes, undefined);
		assert.equal(update.$inc.storage_bytes, -2);
		return { matchedCount: 1 };
	});
	try {
		await assert.rejects(syncTest.commitFileAtomic(connection, { ...file }, 'update', { blob: { _id: 'larger', total_bytes: 9 } }, publish), { status: 413, code: 'vault_too_large' });
		assert.equal(change.mock.callCount(), 0);
		assert.equal(connection.storage_bytes, 0);
		connection.storage_bytes = 110;
		await syncTest.commitFileAtomic(connection, { ...file }, 'update', { blob: { _id: 'smaller', total_bytes: 3 } }, publish);
		assert.equal(connection.storage_bytes, 108);
	} finally { config.obsidian.maxVaultBytes = cap; }
});

test('a failed occupied rename cannot commit the destination displacement first', async () => {
	const source = { _id: 'source', connection: 'conn', host_id: 'host', path: 'a.png', revision: 1, modified_at: new Date(1), size: 0 };
	const destination = { ...source, _id: 'destination', path: 'b.png', last_source: 'obsidian' };
	const connection = { _id: 'conn', host_id: 'host', storage_bytes: 0 };
	const sessions = [];
	const changes = [];
	const publish = async (callback) => {
		const session = {};
		sessions.push(session);
		return callback(session);
	};
	mock.method(ObsidianChange, 'findOne', () => mockQuery(null));
	mock.method(ObsidianFile, 'findOne', () => mockQuery({ ...source }));
	mock.method(ObsidianFile, 'findOneAndUpdate', async (filter, update, options) => {
		assert.equal(options.session, sessions[0]);
		if (filter.path) return { ...destination };
		if (filter._id === 'source') throw new Error('Source write failed');
		assert.match(update.$set.path, /obsidian conflict/);
		return { ...destination, ...update.$set };
	});
	mock.method(ObsidianConnection, 'findOneAndUpdate', async () => ({ sequence: 1 }));
	mock.method(ObsidianConnection, 'updateOne', async (_, update, options) => {
		assert.equal(options.session, sessions[0]);
		return { matchedCount: 1 };
	});
	mock.method(ObsidianChange, 'create', async (rows, opts) => {
		assert.equal(opts.session, sessions[0]);
		changes.push(...rows);
		return rows;
	});
	const mutation = { operation_id: 'rename', operation: 'rename', file_id: 'source', path: 'b.png', base_revision: 1, modified_at: new Date() };
	await assert.rejects(syncTest.applyMutation(connection, 'user', mutation, 'obsidian', publish), /Source write failed/);
	assert.equal(sessions.length, 1);
	assert.equal(changes[0].file, 'destination');
});

test('a concurrent duplicate losing upload replays one conflict without advancing the cursor past its commit', async () => {
	const connection = { _id: 'connection', host_id: 'tenant', sequence: 2 };
	const file = { _id: 'file', path: 'A.png', revision: 2, modified_at: new Date() };
	const mutation = { file_id: 'file', operation_id: 'retry', operation: 'update', upload_id: 'upload', base_revision: 1, modified_at: new Date(Date.now() - 60_000) };
	const session = {};
	let previous;
	mock.method(ObsidianChange, 'findOne', (filter) => {
		assert.deepEqual(filter, { connection: 'connection', host_id: 'tenant', operation_id: 'retry' });
		return mockQuery(previous);
	});
	mock.method(ObsidianFile, 'findOne', () => mockQuery(file));
	mock.method(ObsidianUpload, 'findOne', () => mockQuery({ blob: 'blob' }));
	mock.method(ObsidianBlob, 'findOne', async () => ({ _id: 'blob', sha256: 'sha' }));
	const revisions = mock.method(ObsidianRevision, 'create', async ([row], opts) => {
		assert.equal(opts.session, session);
		assert.equal(row.blob, 'blob');
		return [{ ...row, _id: 'aborted' }];
	});
	const count = mock.method(ObsidianConnection, 'updateOne', async (_, update, opts) => {
		assert.equal(opts.session, session);
		assert.deepEqual(update, { $inc: { conflict_count: 1 } });
		return { matchedCount: 1 };
	});
	mock.method(ObsidianConnection, 'findOneAndUpdate', async (_, update, opts) => {
		assert.equal(opts.session, session);
		return { sequence: 4 };
	});
	mock.method(ObsidianChange, 'create', async ([row], opts) => {
		assert.equal(opts.session, session);
		assert.equal(row.losing_revision, 'aborted');
		previous = { ...row, sequence: 3, losing_revision: 'committed' };
		throw Object.assign(new Error('Duplicate operation'), { code: 11000, keyPattern: { operation_id: 1 } });
	});
	const publish = mock.fn(async (callback) => callback(session));
	for (let i = 0; i < 2; i++) {
		const result = await syncTest.applyMutation(connection, 'user', mutation, 'obsidian', publish);
		assert.equal(result.duplicate, true);
		assert.equal(result.accepted, false);
		assert.equal(result.change.losing_revision_id, 'committed');
		assert.equal(connection.sequence, 3);
	}
	assert.equal(publish.mock.callCount(), 1);
	assert.equal(revisions.mock.callCount(), 1);
	assert.equal(count.mock.callCount(), 1);
});

test('a detached file cannot publish a losing revision after the project gate closes', async () => {
	mock.method(ObsidianChange, 'findOne', () => mockQuery(null));
	mock.method(ObsidianFile, 'findOne', () => mockQuery({ _id: 'file', path: 'Draft.md', revision: 2, projection_detached: true }));
	const count = mock.method(ObsidianConnection, 'updateOne', async () => ({}));
	const publish = async () => { throw Object.assign(new Error('Inactive project'), { code: 'project_not_found' }); };
	await assert.rejects(syncTest.applyMutation({ _id: 'conn', host_id: 'tenant' }, 'user', { operation_id: 'detached', operation: 'trash', file_id: 'file' }, 'obsidian', publish), { code: 'project_not_found' });
	assert.equal(count.mock.callCount(), 0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../config.js';
import mongoose from '../db.js';
import { User } from '../model/user.js';
import { Project } from '../model/project.js';
import { Tenant } from '../modules/tenancy.js';
import { TenantMember } from '../model/tenant_member.js';
import { Note } from '../model/note.js';
import { AuditLog } from '../model/audit_log.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import { ObsidianUpload } from '../model/obsidian_upload.js';
import { ObsidianRevision } from '../model/obsidian_revision.js';
import { ObsidianChange } from '../model/obsidian_change.js';
import { ObsidianBlob } from '../model/obsidian_blob.js';
import { applyMutations, syncStreamientItem, cleanupObsidianRetention, deleteObsidianHostDirectory, __test as syncTest } from '../services/obsidian_sync_service.js';
import { storeBuffer } from '../services/obsidian_blob_service.js';

// Isolated Mongo regression for concurrent public mutations, Streamient-side edits, and
// atomic sequence allocation. It connects to a unique database, cleans up only that database,
// and is skipped by default so the ordinary suite never requires a live Mongo server.
test('concurrent Obsidian mutations and Streamient edits stay atomic', { skip: process.env.RUN_OBSIDIAN_INTEGRATION !== '1', timeout: 60000 }, async (t) => {
	const hostId = `obsidian-atomic-${Date.now()}-${process.pid}`;
	const dbName = `streamient_obsidian_atomic_${process.pid}_${Date.now()}`;
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName });
	t.after(async () => {
		try { await deleteObsidianHostDirectory(hostId); } finally {
			await mongoose.connection.dropDatabase();
			await mongoose.disconnect();
		}
	});
	await Promise.all([User, TenantMember, Project, ObsidianBlob, ObsidianFile, ObsidianUpload, ObsidianRevision, ObsidianChange, ObsidianConnection, Note].map((Model) => Model.createIndexes()));

	const user = await User.create({ email: `${hostId}@example.com`, password: 'integration-password', name: 'Atomic regression', is_active: true });
	const tenant = await Tenant.create({ host_id: hostId, name: 'Atomic regression', owner: user._id, plan: 'pro' });
	await User.updateOne({ _id: user._id }, { $set: { host_id: hostId, tenant: tenant._id } });
	await TenantMember.create({ host_id: hostId, tenant: tenant._id, user: user._id, role: 'owner' });
	const project = await Project.create({ host_id: hostId, name: 'Atomic', owner: user._id });
	const connection = await ObsidianConnection.create({ host_id: hostId, project: project._id, owner: user._id, streamient_folder: 'Streamient', enabled: true });
	async function upload(raw, path = 'Notes/atomic.md') {
		const blob = await storeBuffer(hostId, Buffer.from(raw), 'text/markdown');
		return ObsidianUpload.create({ host_id: hostId, user: user._id, connection: connection._id, path, mime_type: 'text/markdown', total_bytes: blob.total_bytes, received_bytes: blob.total_bytes, sha256: blob.sha256, state: 'complete', blob: blob._id, expires_at: new Date(Date.now() + 60_000) });
	}

	await t.test('two concurrent public mutations advance the file atomically without duplicate projections', async () => {
		const file = await ObsidianFile.create({ connection: connection._id, project: project._id, host_id: hostId, path: 'Notes/concurrent.md', kind: 'markdown', mime_type: 'text/markdown', size: 0, revision: 0, modified_at: new Date(Date.now() - 60_000), last_source: 'obsidian', in_trash: false });
		const [uploadA, uploadB] = await Promise.all([upload('# Content A', file.path), upload('# Content B', file.path)]);
		const base = { file_id: file._id, path: file.path, base_revision: 0, modified_at: new Date(Date.now() - 60_000) };
		const [left, right] = await Promise.all([
			applyMutations(user._id, hostId, connection._id, { mutations: [{ operation_id: 'concurrent-A', operation: 'update', upload_id: uploadA._id, ...base }] }),
			applyMutations(user._id, hostId, connection._id, { mutations: [{ operation_id: 'concurrent-B', operation: 'update', upload_id: uploadB._id, ...base }] }),
		]);
		const outcomes = [left.results[0], right.results[0]];
		const accepted = outcomes.filter((outcome) => outcome.accepted).length;
		assert.ok(accepted >= 1, 'at least one writer commits');

		const stored = await ObsidianFile.findOneAndUpdate({ _id: file._id, host_id: hostId }, { $inc: { revision: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
		assert.equal(stored.revision, accepted, 'each accepted mutation advanced the revision exactly once');
		assert.equal(await Note.countDocuments({ host_id: hostId }), 1, 'no duplicate projection was minted');
	});

	await t.test('a failed first export rolls back both the binding and path, then retries without an empty file', async () => {
		const scope = { host_id: hostId, project: project._id };
		const note = await Note.create({ ...scope, owner: user._id, title: 'Atomic table', content: '<table><tr><td>A</td><td>B</td></tr></table>' });
		const filter = { ...scope, connection: connection._id, note: note._id };
		const limit = config.obsidian.maxVaultBytes;
		try {
			config.obsidian.maxVaultBytes = 1;
			await assert.rejects(syncStreamientItem('note', note._id, hostId), { code: 'vault_too_large' });
		} finally {
			config.obsidian.maxVaultBytes = limit;
		}
		assert.equal(await ObsidianFile.countDocuments(filter), 0);
		assert.equal(await Note.countDocuments({ _id: note._id, 'obsidian_source.file_id': { $ne: null } }), 0);
		const file = await syncStreamientItem('note', note._id, hostId);
		assert.equal(file.path, 'Streamient/Atomic table.md');
		assert.equal(file.revision, 1);
		assert.ok(file.blob);
		assert.equal(await ObsidianFile.countDocuments(filter), 1);
		assert.equal(await Note.countDocuments({ _id: note._id, 'obsidian_source.file_id': file._id }), 1);
		const collision = await Note.create({ ...scope, owner: user._id, title: note.title, content: '<p>Second</p>' });
		const other = await syncStreamientItem('note', collision._id, hostId);
		assert.equal(other.path, 'Streamient/Atomic table-2.md');
		assert.equal(other.revision, 1);
		assert.ok(other.blob);
	});

	await t.test('simultaneous retries record one losing upload, conflict count and sequence', async () => {
		const scope = { connection: connection._id, host_id: hostId };
		const file = await ObsidianFile.create({ ...scope, project: project._id, path: 'Notes/duplicate.md', kind: 'markdown', revision: 2, modified_at: new Date() });
		const incoming = await upload('# Earlier', file.path);
		const before = await ObsidianConnection.findById(connection._id).lean();
		const mutation = { operation_id: 'duplicate-loser', operation: 'update', file_id: file._id, upload_id: incoming._id, base_revision: 1, modified_at: new Date(Date.now() - 60_000) };
		const run = async () => (await applyMutations(user._id, hostId, connection._id, { mutations: [mutation] })).results[0];
		const results = await Promise.all([run(), run()]);
		assert.equal(results.filter((result) => result.duplicate).length, 1);
		assert.ok(results.every((result) => result.conflict && !result.accepted));
		assert.deepEqual(results[0].change, results[1].change);
		const revisions = await ObsidianRevision.find({ ...scope, file: file._id }).lean();
		assert.equal(revisions.length, 1);
		assert.equal(String(revisions[0].blob), String(incoming.blob));
		assert.equal(String(revisions[0]._id), results[0].change.losing_revision_id);
		assert.equal(await ObsidianChange.countDocuments({ ...scope, operation_id: mutation.operation_id }), 1);
		const after = await ObsidianConnection.findById(connection._id).lean();
		assert.equal(after.conflict_count, before.conflict_count + 1);
		assert.equal(after.sequence, before.sequence + 1);
	});

	await t.test('a Streamient-side Markdown edit commits atomically and updates the record', async () => {
		const blob = await storeBuffer(hostId, Buffer.from('# Before'), 'text/markdown');
		const note = await Note.create({ host_id: hostId, project: project._id, owner: user._id, title: 'Editable', content: '<p>Before</p>', text_content: 'Before', obsidian_source: { connection_id: connection._id } });
		const file = await ObsidianFile.create({ connection: connection._id, project: project._id, host_id: hostId, path: 'Notes/editable.md', kind: 'markdown', mime_type: 'text/markdown', size: blob.total_bytes, revision: 0, blob: blob._id, sha256: blob.sha256, note: note._id, modified_at: new Date(Date.now() - 60_000), last_source: 'obsidian', in_trash: false });
		await Note.updateOne({ _id: note._id, host_id: hostId }, { $set: { 'obsidian_source.file_id': file._id } }, { timestamps: false });

		await syncStreamientItem('note', note._id, hostId, { markdown: '# After edit' });

		const storedFile = await ObsidianFile.findOneAndUpdate({ _id: file._id, host_id: hostId }, { $inc: { revision: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
		const storedNote = await Note.findOneAndUpdate({ _id: note._id, host_id: hostId }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
		assert.equal(storedFile.revision, 1, 'the file revision advanced once');
		assert.equal(String(storedFile.note), String(note._id));
		assert.match(storedNote.content, /After edit/);

		const { updateNote } = await import('../services/note_service.js');
		await assert.rejects(updateNote(hostId, note._id, { markdown_content: '---\nstreamient_type: memory\n---\nConvert' }), { code: 'stale_record' });
		assert.equal(await Note.countDocuments({ _id: note._id, updatedAt: storedNote.updatedAt }), 1);
		assert.equal(await ObsidianFile.countDocuments({ _id: file._id, revision: 1, note: note._id }), 1);
		const edits = await Promise.allSettled(['# Left', '# Right'].map((markdown_content) => updateNote(hostId, note._id, { markdown_content }, { channel: 'mcp', expected_updated_at: storedNote.updatedAt.toISOString() })));
		const winner = edits.find((edit) => edit.status === 'fulfilled')?.value;
		assert.ok(winner?.updatedAt > storedNote.updatedAt, edits.map((edit) => edit.reason?.stack || edit.value?.updatedAt).join('\n'));
		assert.match(winner.markdown_content, /^# (Left|Right)$/);
		assert.equal(edits.find((edit) => edit.status === 'rejected')?.reason.code, 'stale_record');
	});

	await t.test('occupied renames publish both changes together and replay the winner', async () => {
		const [source, target] = await ObsidianFile.create(['A.png', 'B.png'].map((path) => ({ connection: connection._id, project: project._id, host_id: hostId, path, kind: 'image', revision: 1, modified_at: new Date(Date.now() - 60_000) })));
		const mutation = { operation_id: 'occupied', operation: 'rename', file_id: source._id, path: target.path, base_revision: 1, modified_at: new Date() };
		const run = () => applyMutations(user._id, hostId, connection._id, { mutations: [mutation] });
		const { results: [winner] } = await run();
		assert.equal(winner.accepted, true);
		assert.equal(winner.conflict, true);
		assert.equal(winner.file.path, 'B.png');
		const { results: [retry] } = await run();
		assert.equal(retry.duplicate, true);
		assert.equal(retry.accepted, true);
		const changes = await ObsidianChange.find({ host_id: hostId, operation_id: { $in: ['occupied', 'occupied:collision'] } }).sort({ sequence: 1 }).lean();
		assert.equal(changes.length, 2);
		assert.equal(String(changes[0].file), String(target._id));
		assert.match(changes[0].path, /obsidian conflict/);
		assert.equal(String(changes[1].file), String(source._id));
		assert.equal(changes[1].sequence, changes[0].sequence + 1);
	});

	await t.test('competing uploads cannot overbook storage and retention releases the winning charge once', async (t) => {
		const limit = config.obsidian.maxVaultBytes;
		t.after(() => { config.obsidian.maxVaultBytes = limit; });
		const current = () => ObsidianConnection.findOneAndUpdate({ _id: connection._id }, { $inc: { storage_bytes: 0 } }, { timestamps: false, returnDocument: 'after' }).lean();
		const snapshot = await current();
		const blob = await storeBuffer(hostId, Buffer.from('last'), 'image/png');
		config.obsidian.maxVaultBytes = snapshot.storage_bytes + blob.total_bytes;
		const paths = ['Quota1.png', 'Quota2.png'];
		const outcomes = await Promise.allSettled(paths.map((path) => {
			const file = new ObsidianFile({ connection: connection._id, project: project._id, host_id: hostId, path, kind: 'image', modified_at: new Date() });
			return syncTest.commitFileAtomic({ ...snapshot }, file, 'create', { blob, source: 'obsidian', modifiedAt: new Date(), operationId: path });
		}));
		const winners = outcomes.filter((result) => result.status === 'fulfilled');
		assert.equal(winners.length, 1, outcomes.map((result) => result.reason?.stack).join('\n'));
		assert.equal(outcomes.find((result) => result.status === 'rejected').reason.code, 'vault_too_large');
		assert.equal((await current()).storage_bytes, config.obsidian.maxVaultBytes);
		assert.equal(await ObsidianFile.countDocuments({ connection: connection._id, path: { $in: paths } }), 1);
		assert.equal(await ObsidianChange.countDocuments({ connection: connection._id, operation_id: { $in: paths } }), 1);
		await ObsidianFile.updateOne({ _id: winners[0].value.file._id }, { $set: { in_trash: true, trashed_at: new Date(0) } });
		assert.equal((await cleanupObsidianRetention()).purged_files, 1);
		assert.equal((await cleanupObsidianRetention()).purged_files, 0);
		assert.equal((await current()).storage_bytes, snapshot.storage_bytes);
		const expired = await ObsidianFile.findById(winners[0].value.file._id);
		const restore = { modifiedAt: new Date(), source: 'obsidian', operationId: 'restore-expired' };
		await assert.rejects(syncTest.commitFileAtomic(snapshot, expired, 'restore', restore), { code: 'upload_required' });
		assert.equal(expired.in_trash, true);
		const replacement = await syncTest.commitFileAtomic(snapshot, expired, 'restore', { ...restore, blob });
		assert.equal(replacement.file.in_trash, false);
		assert.equal((await current()).storage_bytes, config.obsidian.maxVaultBytes);
	});

	await t.test('concurrent change allocations produce unique contiguous sequences', async () => {
		const file = { _id: new mongoose.Types.ObjectId(), path: 'Notes/seq.md', revision: 1, sha256: '', modified_at: new Date(), last_source: 'obsidian', last_device_id: '' };
		const changes = await Promise.all(Array.from({ length: 8 }, (_, index) => syncTest.recordChange(connection, file, 'update', { operationId: `seq-${index}` })));
		const sequences = changes.map((change) => change.sequence);
		assert.equal(new Set(sequences).size, 8, 'every allocation is unique');
		assert.deepEqual([...sequences].sort((a, b) => a - b), Array.from({ length: sequences.length }, (_, index) => Math.min(...sequences) + index), 'allocations are contiguous with no gaps');
	});

	await Promise.all([Note, ObsidianChange, ObsidianRevision, ObsidianUpload, ObsidianFile, ObsidianConnection].map((Model) => Model.deleteMany({ host_id: hostId })));
	await TenantMember.deleteMany({ host_id: hostId });
	await Project.deleteMany({ host_id: hostId });
	await User.deleteMany({ host_id: hostId });
	await AuditLog.deleteMany({ host_id: hostId });
	if (tenant) await Tenant.deleteOne({ _id: tenant._id });
});

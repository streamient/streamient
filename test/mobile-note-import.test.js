import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import fs, { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

import { Note } from '../model/note.js';
import { NoteImportUpload } from '../model/note_import_upload.js';
import { Project } from '../model/project.js';
import { AuditLog } from '../model/audit_log.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { projectWork } from '../services/project_service.js';
import { NOTE_IMPORT_ACTIVE_LIMIT, NOTE_IMPORT_CHUNK_SIZE, NoteImportError, appendChunk, cancelUpload, cleanupOrphanedImportFiles, completeUpload, createUpload, ensureStorageAvailable, getUpload, processUpload } from '../services/note_import_service.js';

function queryResult(value) {
	return { select() { return this; }, read() { return this; }, lean: async () => structuredClone(value) };
}

function checksum(buffer, encoding = 'base64') {
	return crypto.createHash('sha256').update(buffer).digest(encoding);
}

function uploadRequest(buffer, offset, length, digest = checksum(buffer)) {
	const request = Readable.from([buffer]);
	request.headers = { 'upload-offset': String(offset), 'upload-length': String(length), 'upload-checksum': `sha256 ${digest}` };
	return request;
}

describe('mobile resumable note imports', () => {
	const originals = {};
	const hostId = 'host-mobile-test';
	const userId = '507f1f77bcf86cd799439011';
	const projectId = '507f1f77bcf86cd799439012';
	let upload;
	let uploadId;

	beforeEach(() => {
		uploadId = crypto.randomBytes(12).toString('hex');
		upload = { _id: uploadId, host_id: hostId, user: userId, project: projectId, original_name: 'large.txt', title: '', tags: [], mime_type: 'text/plain', total_bytes: 12, received_bytes: 0, state: 'uploading', chunks: [], note: null, error: '', createdAt: new Date(), updatedAt: new Date(), expires_at: new Date(Date.now() + 60_000) };
		originals.findOne = NoteImportUpload.findOne;
		originals.findOneAndUpdate = NoteImportUpload.findOneAndUpdate;
		originals.countDocuments = NoteImportUpload.collection.countDocuments;
		originals.create = NoteImportUpload.create;
		originals.updateOne = NoteImportUpload.updateOne;
		originals.projectFindOne = Project.findOneAndUpdate;
		originals.noteFindOne = Note.findOne;
		Note.findOne = () => queryResult(null);

		const matches = (filter) => String(filter._id) === uploadId && String(filter.user) === userId && filter.host_id === hostId && (!filter.state || (typeof filter.state === 'string' ? filter.state === upload.state : filter.state.$in.includes(upload.state))) && (filter.received_bytes === undefined || filter.received_bytes === upload.received_bytes);
		NoteImportUpload.findOne = (filter) => queryResult(matches(filter) ? upload : null);
		NoteImportUpload.findOneAndUpdate = (filter, update) => ({ lean: async () => {
			if (!matches(filter)) return null;
			Object.assign(upload, update.$set || {});
			if (update.$push?.chunks) upload.chunks.push(update.$push.chunks);
			upload.updatedAt = new Date();
			return structuredClone(upload);
		} });
		NoteImportUpload.collection.countDocuments = async () => 0;
		Project.findOneAndUpdate = () => queryResult({ _id: projectId });
	});

	afterEach(async () => {
		NoteImportUpload.findOne = originals.findOne;
		NoteImportUpload.findOneAndUpdate = originals.findOneAndUpdate;
		NoteImportUpload.collection.countDocuments = originals.countDocuments;
		NoteImportUpload.create = originals.create;
		NoteImportUpload.updateOne = originals.updateOne;
		Project.findOneAndUpdate = originals.projectFindOne;
		Note.findOne = originals.noteFindOne;
		await rm(path.resolve('assets', 'import', 'mobile', uploadId), { recursive: true, force: true });
	});

	it('accepts multi-gigabyte session lengths without an application ceiling', async () => {
		const totalBytes = 3 * 1024 * 1024 * 1024;
		NoteImportUpload.create = async ([data]) => [{ ...upload, ...data, _id: uploadId, received_bytes: 0, state: 'uploading', chunks: [], createdAt: new Date(), updatedAt: new Date() }];
		const created = await createUpload(userId, hostId, { project_id: projectId, file_name: 'huge.txt', mime_type: 'text/plain', upload_length: totalBytes });
		assert.equal(created.upload_length, totalBytes);
		assert.equal(created.chunk_size, 20_000_000);
	});

	it('limits concurrent sessions rather than total document bytes', async () => {
		NoteImportUpload.create = async ([data]) => [{ ...upload, ...data }];
		NoteImportUpload.collection.countDocuments = async () => NOTE_IMPORT_ACTIVE_LIMIT + 1;
		await assert.rejects(createUpload(userId, hostId, { project_id: projectId, file_name: 'huge.txt', upload_length: 5_000_000_000 }), (err) => err instanceof NoteImportError && err.status === 429 && err.code === 'active_upload_limit');
	});

	it('rejects checksum mismatch, then accepts and idempotently retries a chunk', async () => {
		const body = Buffer.from('hello world!');
		await assert.rejects(appendChunk(userId, hostId, uploadId, uploadRequest(body, 0, body.length, checksum(Buffer.from('wrong')))), (err) => err.status === 460 && err.code === 'checksum_mismatch');
		assert.equal(upload.received_bytes, 0);

		const first = await appendChunk(userId, hostId, uploadId, uploadRequest(body, 0, body.length));
		assert.equal(first.upload_offset, body.length);
		assert.equal(upload.chunks.length, 1);

		const retry = await appendChunk(userId, hostId, uploadId, uploadRequest(body, 0, body.length, checksum(body, 'hex')));
		assert.equal(retry.upload_offset, body.length);
		assert.equal(upload.chunks.length, 1);
	});

	it('accepts variable pieces, exact retries, and verifies contiguous completion', async () => {
		const partial = Buffer.from('hello');
		const first = await appendChunk(userId, hostId, uploadId, uploadRequest(partial, 0, upload.total_bytes));
		assert.equal(first.upload_offset, 5);
		await appendChunk(userId, hostId, uploadId, uploadRequest(partial, 0, upload.total_bytes));
		assert.equal(upload.chunks.length, 1);
		const rest = Buffer.from(' world!');
		await appendChunk(userId, hostId, uploadId, uploadRequest(rest, 5, upload.total_bytes));
		assert.equal(upload.received_bytes, upload.total_bytes);
		assert.deepEqual(upload.chunks.map(({ offset, size }) => [offset, size]), [[0, 5], [5, 7]]);
	});

	it('rejects empty pieces even at the completed offset', async () => {
		upload.received_bytes = upload.total_bytes;
		await assert.rejects(appendChunk(userId, hostId, uploadId, uploadRequest(Buffer.alloc(0), upload.total_bytes, upload.total_bytes)), (err) => err.code === 'empty_chunk');
	});

	it('retains 20 MB client compatibility and rejects oversized pieces', async () => {
		upload.total_bytes = 20_000_001;
		await assert.rejects(appendChunk(userId, hostId, uploadId, uploadRequest(Buffer.alloc(20_000_001), 0, upload.total_bytes)), (err) => err.code === 'chunk_too_large');
		assert.equal(upload.received_bytes, 0);
		const first = await appendChunk(userId, hostId, uploadId, uploadRequest(Buffer.alloc(20_000_000), 0, upload.total_bytes));
		assert.equal(first.upload_offset, 20_000_000);
		const last = await appendChunk(userId, hostId, uploadId, uploadRequest(Buffer.alloc(1), 20_000_000, upload.total_bytes));
		assert.equal(last.upload_offset, upload.total_bytes);
	});

	it('rejects mismatched overlap and isolates sessions by tenant', async () => {
		const body = Buffer.from('hello world!');
		await appendChunk(userId, hostId, uploadId, uploadRequest(body, 0, body.length));
		const replacement = Buffer.from('HELLO WORLD!');
		await assert.rejects(appendChunk(userId, hostId, uploadId, uploadRequest(replacement, 0, replacement.length)), (err) => err.status === 409 && err.code === 'overlap_conflict');
		await assert.rejects(getUpload(userId, 'other-tenant', uploadId), (err) => err.status === 404 && err.code === 'upload_not_found');
	});

	it('re-verifies stored chunks before queuing extraction', async () => {
		const body = Buffer.from('hello world!');
		await appendChunk(userId, hostId, uploadId, uploadRequest(body, 0, body.length));
		await rm(path.resolve('assets', 'import', 'mobile', uploadId, 'chunks', '0.part'), { force: true });
		await assert.rejects(completeUpload(userId, hostId, uploadId), (err) => err.status === 409 && err.code === 'chunk_integrity_conflict');
	});

	it('resumes from the server-reported offset after a client restart', async () => {
		upload.total_bytes = 24;
		upload.received_bytes = 12;
		const resumed = await getUpload(userId, hostId, uploadId, { touch: true });
		assert.equal(resumed.upload_offset, 12);
		assert.equal(resumed.upload_length, upload.total_bytes);
		assert.equal(resumed.state, 'uploading');
	});

	it('returns not found after MongoDB expires a session', async () => {
		NoteImportUpload.findOne = () => queryResult(null);
		await assert.rejects(getUpload(userId, hostId, uploadId), (err) => err.status === 404 && err.code === 'upload_not_found');
	});

	it('rejects a chunk when available storage cannot cover it plus reserve', async () => {
		await assert.rejects(ensureStorageAvailable(path.resolve('assets', 'import', 'mobile', uploadId), Number.MAX_SAFE_INTEGER), (err) => err.status === 507 && err.code === 'insufficient_storage');
	});

	it('marks extraction failures and retains the assembled source for retry', async () => {
		const binary = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
		upload = { ...upload, original_name: 'broken.bin', mime_type: 'application/octet-stream', total_bytes: binary.length, received_bytes: binary.length, state: 'processing', chunks: [{ offset: 0, size: binary.length, checksum: `sha256 ${checksum(binary)}` }] };
		const chunksPath = path.resolve('assets', 'import', 'mobile', uploadId, 'chunks');
		await mkdir(chunksPath, { recursive: true });
		await writeFile(path.join(chunksPath, '0.part'), binary);
		NoteImportUpload.findOne = () => queryResult(upload);
		NoteImportUpload.updateOne = async (_filter, update) => Object.assign(upload, update.$set || {});
		NoteImportUpload.findOneAndUpdate = (_filter, update) => ({ read() { return this; }, lean: async () => { Object.assign(upload, update.$set || {}); return structuredClone(upload); } });

		await assert.rejects(processUpload(uploadId), /binary and cannot be imported/);
		assert.equal(upload.state, 'failed');
		assert.equal((await stat(path.resolve('assets', 'import', 'mobile', uploadId, 'source.bin'))).size, binary.length);
	});

	it('fences imported note publication so a deactivated project marks the upload failed', async () => {
		const text = Buffer.from('importable text content');
		upload = { ...upload, original_name: 'plain.txt', mime_type: 'text/plain', total_bytes: text.length, received_bytes: text.length, state: 'processing', chunks: [{ offset: 0, size: text.length, checksum: `sha256 ${checksum(text)}` }] };
		const chunksPath = path.resolve('assets', 'import', 'mobile', uploadId, 'chunks');
		await mkdir(chunksPath, { recursive: true });
		await writeFile(path.join(chunksPath, '0.part'), text);
		NoteImportUpload.findOne = () => queryResult(upload);
		NoteImportUpload.updateOne = async (_filter, update) => Object.assign(upload, update.$set || {});
		NoteImportUpload.findOneAndUpdate = (_filter, update) => ({ read() { return this; }, lean: async () => { Object.assign(upload, update.$set || {}); return structuredClone(upload); } });

		const projectFindOneAndUpdate = Project.findOneAndUpdate;
		const projectUpdateOne = Project.updateOne;
		try {
			// Accept the lease acquisition but reject the in-transaction fence, so
			// createNote's shared project fence aborts publication.
			Project.findOneAndUpdate = (filter) => {
				const holdsLease = Object.keys(filter).some((key) => key.startsWith('active_work.'));
				return queryResult(holdsLease ? null : { _id: projectId });
			};
			Project.updateOne = async () => ({ matchedCount: 1, modifiedCount: 1 });
			await assert.rejects(processUpload(uploadId), (err) => err.code === 'project_not_found');
			assert.equal(upload.state, 'failed');
			assert.match(upload.error, /Active project not found/);
		} finally {
			Project.findOneAndUpdate = projectFindOneAndUpdate;
			Project.updateOne = projectUpdateOne;
		}
	});

	it('checks space for the assembled file before writing it and keeps the automatic retry active', async () => {
		const size = Number.MAX_SAFE_INTEGER;
		Object.assign(upload, { state: 'processing', total_bytes: size, received_bytes: size, chunks: [{ offset: 0, size }] });
		NoteImportUpload.findOneAndUpdate = (_filter, update) => ({ lean: async () => { Object.assign(upload, update.$set); return structuredClone(upload); } });
		await assert.rejects(processUpload(uploadId, { attempts: 1, maxAttempts: 3 }), { code: 'insufficient_storage' });
		assert.equal(upload.state, 'processing');
		await assert.rejects(stat(path.resolve('assets', 'import', 'mobile', uploadId, 'source.txt')), { code: 'ENOENT' });
		await assert.rejects(processUpload(uploadId, { attempts: 3, maxAttempts: 3 }), { code: 'insufficient_storage' });
		assert.equal(upload.state, 'failed');
	});

	it('removes a short assembled file after a size mismatch', async () => {
		Object.assign(upload, { state: 'processing', total_bytes: 2, received_bytes: 2, chunks: [{ offset: 0, size: 2 }] });
		const directory = path.resolve('assets', 'import', 'mobile', uploadId);
		await mkdir(path.join(directory, 'chunks'), { recursive: true });
		await writeFile(path.join(directory, 'chunks', '0.part'), 'a');
		NoteImportUpload.findOneAndUpdate = (_filter, update) => ({ lean: async () => { Object.assign(upload, update.$set); return structuredClone(upload); } });
		await assert.rejects(processUpload(uploadId), /Assembled file size mismatch/);
		await assert.rejects(stat(path.join(directory, 'source.txt')), { code: 'ENOENT' });
		assert.equal((await stat(path.join(directory, 'chunks', '0.part'))).size, 1);
	});

	for (const alreadyPublished of [false, true]) {
		it(`keeps a completed ${alreadyPublished ? 'resumed' : 'new'} import when temporary file cleanup fails`, async (t) => {
			const note = { _id: uploadId, project: projectId, title: 'Imported note' };
			const body = Buffer.from('Text ready to publish');
			Object.assign(upload, { state: 'processing', total_bytes: body.length, received_bytes: body.length, chunks: [{ offset: 0, size: body.length }] });
			const directory = path.resolve('assets', 'import', 'mobile', uploadId);
			await mkdir(path.join(directory, 'chunks'), { recursive: true });
			await writeFile(path.join(directory, 'chunks', '0.part'), body);
			t.mock.method(projectWork, 'acquire', async () => ({ projectId, release: async () => {}, publish: (persist) => persist() }));
			t.mock.method(AuditLog, 'create', async () => ({}));
			t.mock.method(ObsidianConnection, 'findOne', () => queryResult(null));
			t.mock.method(Note, 'findOne', () => queryResult(alreadyPublished ? note : null));
			t.mock.method(Note, 'findOneAndUpdate', () => queryResult(note));
			NoteImportUpload.findOneAndUpdate = (filter, update) => {
				if (filter._id !== uploadId) return queryResult({ _id: filter._id, state: 'uploading' });
				Object.assign(upload, update.$set);
				return queryResult(upload);
			};
			const originalRm = fs.rm;
			let blocked = true;
			fs.rm = async (file, ...args) => {
				if (file === directory && blocked) throw Object.assign(new Error('Cleanup denied'), { code: 'EACCES' });
				return originalRm(file, ...args);
			};
			syncBuiltinESMExports();
			try {
				await processUpload(uploadId);
				assert.equal(upload.state, 'complete');
				assert.equal(upload.note, uploadId);
				assert.equal(upload.error, '');
				assert.ok((await stat(directory)).isDirectory());
				blocked = false;
				assert.equal(await cleanupOrphanedImportFiles(), 1);
				await assert.rejects(stat(directory), { code: 'ENOENT' });
			} finally {
				fs.rm = originalRm;
				syncBuiltinESMExports();
			}
		});
	}

	it('repeated cancellation returns the canceled session and retries cleanup', async () => {
		assert.equal((await cancelUpload(userId, hostId, uploadId)).state, 'canceled');
		assert.equal((await cancelUpload(userId, hostId, uploadId)).state, 'canceled');
		upload.state = 'processing';
		await assert.rejects(cancelUpload(userId, hostId, uploadId), { status: 409 });
	});

	it('enforces the exact bounded chunk constant and seven-day TTL schema', () => {
		const modelSource = String(NoteImportUpload.schema.indexes().find(([fields]) => fields.expires_at)?.[1]?.expireAfterSeconds);
		assert.equal(NOTE_IMPORT_CHUNK_SIZE, 20_000_000);
		assert.equal(modelSource, '0');
	});
});

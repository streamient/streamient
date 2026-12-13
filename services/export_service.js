import { acquireTenantWork } from '../modules/tenancy.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import { Export } from '../model/export.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { GraphLink } from '../model/graph_link.js';
import { User } from '../model/user.js';
import { MongoQueue, MongoWorker } from '../modules/mongo_queue.js';
import { EXPORT_ADMISSION_OPTIONS } from './export_ttl_migration_service.js';
import { sendExportReadyEmail, wasEmailAccepted } from './email_service.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('export');
export const EXPORT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'export');
export const EXPORT_QUEUE = 'account-export';
const EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_EMAIL_ATTEMPTS = 8;
const ACTIVE_STATUSES = ['pending', 'processing'];

async function enqueueExport(doc, { recover = false } = {}) {
	return MongoQueue.add(EXPORT_QUEUE, { export_id: String(doc._id), host_id: doc.host_id }, { jobId: String(doc._id), dedupKey: String(doc._id), maxAttempts: 3, ...(recover ? { requeueCompleted: true, requeueFailed: true } : {}) });
}

export async function startExport(userId, hostId, userEmail, userName) {
	const release = await acquireTenantWork(hostId);
	try {
		await Export.collection.createIndex({ host_id: 1 }, EXPORT_ADMISSION_OPTIONS);
		let doc;
		try { doc = await Export.create({ token: crypto.randomBytes(32).toString('hex'), owner: userId, host_id: hostId, user_email: userEmail, user_name: userName }); }
		catch (err) { if (err.code === 11000) throw new Error('An export is already in progress'); throw err; }
		// A crash between admission and enqueue is recovered by the scheduler.
		await enqueueExport(doc);
		return doc;
	} finally { await release(); }
}

export async function recoverExports() {
	const now = new Date();
	const due = { status: 'ready', email_sent_at: null, expires_at: { $gt: now }, $or: [{ email_retry_at: null }, { email_retry_at: { $lte: now } }], $nor: [{ email_attempts: { $gte: MAX_EMAIL_ATTEMPTS } }] };
	for await (const doc of Export.find({ $or: [{ status: { $in: ACTIVE_STATUSES } }, due] }).lean().cursor()) {
		try {
			// A ready-but-unsent export must resurrect a completed or failed job so its notification is attempted.
			await enqueueExport(doc, { recover: doc.status === 'ready' });
			const existing = await MongoQueue.getJob(String(doc._id));
			if (ACTIVE_STATUSES.includes(doc.status) && (existing?.status === 'failed' || existing?.status === 'completed')) await Export.updateOne({ _id: doc._id, status: { $in: ACTIVE_STATUSES } }, { $set: { status: 'failed', error: 'Export interrupted; please retry' } });
		} catch (err) { if (err.code !== 'account_unavailable') throw err; }
	}
}

async function* jsonRecords(model, filter, signal) {
	let separator = '';
	const cursor = model.find(filter).lean().cursor();
	try {
		yield '[';
		for await (const row of cursor) { signal?.throwIfAborted(); yield `${separator}${JSON.stringify(row)}`; separator = ','; }
		yield ']';
	} finally { await cursor.close(); }
}

export async function writeExportArchive(filePath, hostId, signal) {
	await fs.promises.mkdir(EXPORT_DIR, { recursive: true });
	const output = fs.createWriteStream(filePath, { flags: 'wx' });
	const archive = new ZipArchive({ zlib: { level: 9 } });
	const sources = [];
	const abort = () => { archive.abort(); for (const source of sources) source.destroy(signal?.reason || new Error('Export aborted')); output.destroy(signal?.reason || new Error('Export aborted')); };
	signal?.addEventListener('abort', abort, { once: true });
	archive.on('error', (err) => output.destroy(err));
	output.on('error', () => { archive.abort(); for (const source of sources) source.destroy(); });
	archive.pipe(output);
	const done = finished(output);
	try {
		signal?.throwIfAborted();
		for (const [model, name, filter] of [[Note, 'notes', { in_trash: false }], [Memory, 'memories', { in_trash: false }], [Url, 'urls', { in_trash: false }], [Email, 'emails', { in_trash: false }], [GraphLink, 'links', {}]]) {
			const source = Readable.from(jsonRecords(model, { host_id: hostId, ...filter }, signal));
			source.on('error', (err) => output.destroy(err));
			sources.push(source);
			archive.append(source, { name: `${name}.json` });
		}
		await Promise.all([archive.finalize(), done]);
		signal?.throwIfAborted();
	} catch (err) { abort(); await done.catch(() => {}); throw err; }
	finally { signal?.removeEventListener('abort', abort); }
}

async function hasExportArchive(filePath) {
	if (!filePath) return false;
	try { return (await fs.promises.stat(filePath)).isFile(); }
	catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false; throw err; }
}

export async function processExport(exportId, hostId, { signal, assertOwnership, isOwner, withOwnership = (callback) => callback(undefined), attempts = 1, maxAttempts = 3 } = {}) {
	signal?.throwIfAborted();
	const doc = await Export.findOneAndUpdate({ _id: exportId, host_id: hostId }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).lean();
	if (!doc || (!ACTIVE_STATUSES.includes(doc.status) && doc.status !== 'ready')) return;
	const filePath = doc.status === 'ready' ? doc.file_path : doc.file_path || path.join(EXPORT_DIR, `export-${hostId}-${doc.token}.${crypto.randomUUID()}.zip`);
	const temporaryPath = `${filePath}.part`;
	let published = doc.status === 'ready';
	let created = false;
	try {
		if (doc.status !== 'ready') {
			await assertOwnership?.();
			await withOwnership((session) => Export.updateOne({ _id: doc._id, status: { $in: ACTIVE_STATUSES } }, { $set: { status: 'processing', attempt_path: filePath, error: '' } }, { session }));
			// Each attempt owns an immutable file; only its fenced metadata transaction can publish it.
			if (!await fs.promises.stat(filePath).then(() => true, (err) => { if (err.code === 'ENOENT') return false; throw err; })) {
				await writeExportArchive(temporaryPath, hostId, signal);
				signal?.throwIfAborted();
				await assertOwnership?.();
				await fs.promises.rename(temporaryPath, filePath);
				created = true;
			}
			signal?.throwIfAborted();
			await assertOwnership?.();
			doc.expires_at = new Date(Date.now() + EXPIRY_MS);
			const result = await withOwnership((session) => Export.updateOne({ _id: doc._id, status: { $in: ACTIVE_STATUSES } }, { $set: { file_path: filePath, status: 'ready', expires_at: doc.expires_at, error: '' }, $unset: { attempt_path: '' } }, { session }));
			if (!result.matchedCount) throw new Error('Export publication changed');
			published = true;
		}
		const checkTime = new Date();
		if (!doc.email_sent_at && (doc.email_attempts || 0) < MAX_EMAIL_ATTEMPTS && !(doc.email_retry_at > checkTime) && doc.expires_at > checkTime) {
			const archiveExists = await hasExportArchive(filePath);
			const user = archiveExists && !doc.user_email ? await User.findById(doc.owner).select('email name').lean() : null;
			signal?.throwIfAborted();
			await assertOwnership?.();
			const now = new Date();
			if (doc.expires_at <= now) return;
			const due = { _id: doc._id, host_id: hostId, status: 'ready', file_path: filePath ?? null, email_sent_at: null, expires_at: { $gt: now }, email_retry_at: doc.email_retry_at ?? null, email_attempts: doc.email_attempts ?? null };
			if (!archiveExists) {
				await withOwnership((session) => Export.updateOne(due, { $set: { status: 'failed', error: 'Export archive is unavailable. Start a new export.' }, $unset: { file_path: '' } }, { session }));
				return;
			}
			// Reserve before SMTP so a lost acknowledgement still consumes this attempt.
			const retryAt = new Date(now.getTime() + 60_000 * 2 ** (doc.email_attempts || 0));
			const reserved = await withOwnership((session) => Export.updateOne(due, { $inc: { email_attempts: 1 }, $set: { email_retry_at: retryAt } }, { session }));
			if (!reserved.matchedCount || doc.expires_at <= new Date()) return;
			signal?.throwIfAborted();
			const delivery = await sendExportReadyEmail(doc.user_email || user?.email, doc.user_name || user?.name, doc.token);
			if (!wasEmailAccepted(delivery)) throw new Error('Export email was not accepted by SMTP');
			await withOwnership((session) => Export.updateOne({ _id: doc._id }, { $set: { email_sent_at: new Date() } }, { session }));
		}
	} catch (err) {
		if (!published && (!isOwner || await isOwner())) await withOwnership((session) => Export.updateOne({ _id: doc._id, status: { $in: ACTIVE_STATUSES } }, { $set: { status: attempts < maxAttempts ? 'pending' : 'failed', error: String(err.message || err).slice(0, 1000) }, $unset: { attempt_path: '' } }, { session }), { allowAborted: true });
		throw err;
	} finally {
		if (doc.status !== 'ready') await fs.promises.rm(temporaryPath, { force: true });
		// Preserve files when commit acknowledgement is uncertain; orphan cleanup can retry later.
		if (created && !published && !await Export.findOneAndUpdate({ file_path: filePath }, { $inc: { __v: 0 } }, { timestamps: false }).catch(() => true)) await fs.promises.rm(filePath, { force: true });
	}
}

export function createExportWorker() {
	return new MongoWorker({ queue: EXPORT_QUEUE, concurrency: 1, handlerTimeoutMs: 60 * 60 * 1000, retryDelayMs: 30000, handler: (job) => processExport(job.data.export_id, job.data.host_id, job) });
}

export async function getExportStatus(hostId) { return Export.findOne({ host_id: hostId }).sort({ createdAt: -1 }).lean(); }

export async function getExportFile(token, hostId) {
	const doc = await Export.findOneAndUpdate({ token, host_id: hostId, status: 'ready' }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).lean();
	if (!doc || !doc.expires_at || doc.expires_at <= new Date() || !fs.existsSync(doc.file_path)) return null;
	return doc.file_path;
}

export async function cleanupExpiredExports() {
	const indexes = await Export.collection.listIndexes().toArray().catch((err) => { if (err.code === 26) return []; throw err; });
	if (indexes.some((index) => index.key?.expires_at === 1 && index.expireAfterSeconds !== undefined)) throw new Error('Run migrate-export-indexes.mjs before export cleanup');
	const now = new Date();
	const expired = await Export.find({ status: 'ready', expires_at: { $lt: now } }).lean();
	let cleaned = 0;
	for (const doc of expired) {
		try {
			if (doc.file_path) {
				if (path.dirname(path.resolve(doc.file_path)) !== path.resolve(EXPORT_DIR)) throw new Error('Export path is outside export directory');
				await fs.promises.unlink(doc.file_path).catch((err) => { if (err.code !== 'ENOENT') throw err; });
			}
			await Export.deleteOne({ _id: doc._id, status: 'ready', expires_at: { $lt: now } });
			cleaned++;
		} catch (err) { log.warn({ err, export_id: doc._id }, 'Export cleanup retained metadata for retry'); }
	}
	const entries = await fs.promises.readdir(EXPORT_DIR, { withFileTypes: true }).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
	for (const entry of entries) {
		if (!entry.isFile() || !/^export-.+-(?:[a-f0-9]{64}(?:\.[a-f0-9-]{36})?|[0-9]{13})\.zip(?:\.[a-f0-9-]{36})?(?:\.part)?$/.test(entry.name)) continue;
		const filePath = path.join(EXPORT_DIR, entry.name);
		const hostId = entry.name.replace(/^export-/, '').replace(/-(?:[a-f0-9]{64}(?:\.[a-f0-9-]{36})?|[0-9]{13})\.zip.*$/, '');
		try {
			if ((await fs.promises.stat(filePath)).mtimeMs >= now.getTime() - EXPIRY_MS) continue;
			const archivePath = filePath.replace(/\.part$/, '');
			const owner = { host_id: hostId, $or: [{ file_path: filePath }, { status: 'processing', attempt_path: archivePath }] };
			if (await Export.findOneAndUpdate(owner, { $inc: { __v: 0 } }, { timestamps: false })) continue;
			await fs.promises.unlink(filePath);
		}
		catch (err) { if (err.code !== 'ENOENT') log.warn({ err, file_path: filePath }, 'Orphan export cleanup failed'); }
	}
	return cleaned;
}

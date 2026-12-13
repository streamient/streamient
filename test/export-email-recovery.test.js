import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';
import { wasEmailAccepted } from '../services/email_service.js';

const source = fs.readFileSync(new URL('../services/export_service.js', import.meta.url), 'utf8');

function extract(name) {
	const match = new RegExp(`^(?:export )?(?:async )?function(?:\\*)? ${name}\\(`, 'm').exec(source);
	assert.ok(match, `missing function ${name}`);
	const next = /\n(?:export )?(?:async )?function(?:\*)? \w+\(/g;
	next.lastIndex = match.index + match[0].length;
	return source.slice(match.index, next.exec(source)?.index ?? source.length).replace(/^export /, '');
}

function load(names, globals) {
	const context = vm.createContext({ MAX_EMAIL_ATTEMPTS: 8, Date, Number, String, Math, Set, Map, Error, Buffer, crypto, path, fs, structuredClone, wasEmailAccepted, ...globals });
	vm.runInContext(names.map(extract).join('\n'), context);
	return context;
}

const existingArchive = { promises: { stat: async () => ({ isFile: () => true }) } };
const query = (value) => ({ lean: async () => structuredClone(value) });

function setValue(obj, key, value) {
	const parts = key.split('.');
	let target = obj;
	for (const part of parts.slice(0, -1)) target = target[part] ||= {};
	target[parts.at(-1)] = value;
}

test('an unaccepted export email stays unsent and a retry delivers the notification', async () => {
	const row = { _id: 'export', host_id: 'host', token: 'token', owner: 'owner', user_email: 'synthetic@example.invalid', file_path: '/virtual/archive.zip', status: 'ready', expires_at: new Date(Date.now() + 60_000), email_sent_at: null };
	let emails = 0;
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'], EXPORT_DIR: '/virtual', EXPORT_QUEUE: 'account-export', EXPIRY_MS: 24 * 60 * 60 * 1000,
		Export: {
			findOneAndUpdate: () => query(row),
			updateOne: async (filter, update) => {
				const statusFilter = filter?.status;
				if (statusFilter?.$in && !statusFilter.$in.includes(row.status)) return { matchedCount: 0 };
				for (const [key, value] of Object.entries(update.$inc || {})) row[key] = (row[key] || 0) + value;
				for (const [key, value] of Object.entries(update.$set || {})) setValue(row, key, value);
				return { matchedCount: 1 };
			},
		},
		User: { findById: () => ({ select: () => ({ lean: async () => null }) }) },
		sendExportReadyEmail: async (email) => ++emails === 1 ? { accepted: [], rejected: [email] } : { accepted: [email] },
		log: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
		fs: existingArchive,
		writeExportArchive: async () => {},
	});

	await assert.rejects(context.processExport('export', 'host'), /Export email was not accepted by SMTP/);
	assert.equal(row.email_sent_at, null);
	assert.equal(row.status, 'ready');
	assert.equal(emails, 1);
	assert.equal(row.email_attempts, 1);
	assert.ok(row.email_retry_at > new Date());
	await context.processExport('export', 'host');
	assert.equal(emails, 1);
	row.email_retry_at = new Date(0);

	await context.processExport('export', 'host');
	assert.equal(emails, 2);
	assert.ok(row.email_sent_at, 'a successful retry marks the notification sent');
});

test('recovery requeues a completed ready-but-unsent export job', async () => {
	const row = { _id: 'export', host_id: 'host', status: 'ready', expires_at: new Date(Date.now() + 60_000), email_sent_at: null };
	let addOptions;
	const context = load(['enqueueExport', 'recoverExports'], {
		ACTIVE_STATUSES: ['pending', 'processing'], EXPORT_QUEUE: 'account-export',
		Export: { find: () => ({ lean() { return this; }, async *cursor() { yield row; } }), updateOne: async () => ({ matchedCount: 0 }) },
		MongoQueue: { add: async (_queue, _data, options) => { addOptions = options; return null; }, getJob: async () => ({ status: 'completed' }) },
	});
	await context.recoverExports();
	assert.equal(addOptions.dedupKey, 'export');
	assert.equal(addOptions.requeueCompleted, true);
	assert.equal(addOptions.requeueFailed, true);
});

test('recovery does not force-requeue an active export job', async () => {
	const row = { _id: 'export', host_id: 'host', status: 'processing', email_sent_at: null };
	let addOptions;
	let failed = [];
	const context = load(['enqueueExport', 'recoverExports'], {
		ACTIVE_STATUSES: ['pending', 'processing'], EXPORT_QUEUE: 'account-export',
		Export: { find: () => ({ lean() { return this; }, async *cursor() { yield row; } }), updateOne: async (filter, update) => { failed.push(update.$set.status); return { matchedCount: 1 }; } },
		MongoQueue: { add: async (_queue, _data, options) => { addOptions = options; return null; }, getJob: async () => ({ status: 'failed' }) },
	});
	await context.recoverExports();
	assert.equal(addOptions.requeueCompleted, undefined);
	assert.equal(addOptions.requeueFailed, undefined);
	assert.deepEqual(failed, ['failed']);
});

test('expired and exhausted exports cannot send even when a job was already queued', async () => {
	const row = { _id: 'id', status: 'ready', user_email: 'test@example.invalid', file_path: '/mock/archive.zip', expires_at: new Date(0) };
	let sent = 0;
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'], Export: { findOneAndUpdate: () => query(row), updateOne: async () => {} },
		sendExportReadyEmail: async () => { sent++; }, fs: existingArchive,
	});
	await context.processExport('id', 'host');
	row.expires_at = new Date(Date.now() + 60_000);
	row.email_attempts = 8;
	await context.processExport('id', 'host');
	assert.equal(sent, 0);
});

test('a lost database acknowledgement after SMTP acceptance still consumes the last attempt', async () => {
	const row = { _id: 'id', status: 'ready', user_email: 'test@example.invalid', file_path: '/mock/archive.zip', expires_at: new Date(Date.now() + 60_000), email_attempts: 7 };
	let sent = 0;
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'],
		Export: {
			findOneAndUpdate: () => query(row),
			updateOne: async (filter, update) => {
				if (update.$set.email_sent_at) throw Error('ack lost');
				if (!update.$inc) return { matchedCount: 0 };
				assert.equal(filter.email_attempts, row.email_attempts);
				row.email_attempts += update.$inc.email_attempts;
				row.email_retry_at = update.$set.email_retry_at;
				return { matchedCount: 1 };
			},
		},
		sendExportReadyEmail: async (email) => {
			assert.equal(row.email_attempts, 8);
			assert.ok(row.email_retry_at > new Date());
			sent++;
			return { accepted: [email] };
		},
		fs: existingArchive,
	});
	await assert.rejects(context.processExport('id', 'host'), /ack lost/);
	row.email_retry_at = new Date(0);
	await context.processExport('id', 'host');
	assert.equal(sent, 1);
});

test('a slow reservation cannot send an expired export', async () => {
	const row = { _id: 'id', status: 'ready', user_email: 'test@example.invalid', file_path: '/mock/archive.zip', expires_at: new Date(Date.now() + 60_000) };
	let reserved = false;
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'],
		Export: {
			findOneAndUpdate: () => ({ lean: async () => row }),
			updateOne: async () => { reserved = true; row.expires_at = new Date(0); return { matchedCount: 1 }; },
		},
		sendExportReadyEmail: async () => assert.fail('expired export'),
		fs: existingArchive,
	});
	await context.processExport('id', 'host');
	assert.equal(reserved, true);
});

test('a missing archive fails the guarded ready export without consuming an email attempt', async () => {
	const row = { _id: 'id', host_id: 'host', status: 'ready', token: 'token', user_email: 'test@example.invalid', file_path: '/mock/archive.zip', expires_at: new Date(Date.now() + 60_000), email_attempts: 2, email_retry_at: new Date(0) };
	const session = {};
	const missing = Object.assign(new Error('Missing archive'), { code: 'ENOENT' });
	let writes = 0;
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'],
		Export: {
			findOneAndUpdate: () => query(row),
			updateOne: async (filter, update, options) => {
				writes++;
				assert.equal(options.session, session);
				assert.equal(filter._id, row._id);
				assert.equal(filter.host_id, row.host_id);
				assert.equal(filter.status, 'ready');
				assert.equal(filter.file_path, row.file_path ?? null);
				assert.equal(filter.email_attempts, 2);
				assert.equal(filter.email_sent_at, null);
				assert.ok(filter.expires_at.$gt < row.expires_at);
				assert.equal(update.$set.status, 'failed');
				assert.match(update.$set.error, /Start a new export/);
				assert.equal(update.$unset.file_path, '');
				assert.equal(update.$inc, undefined);
				return { matchedCount: 1 };
			},
		},
		sendExportReadyEmail: async () => assert.fail('a missing archive was emailed'),
		fs: { promises: { stat: async () => { throw missing; } } },
	});
	const withOwnership = callback => callback(session);
	await context.processExport('id', 'host', { withOwnership });
	delete row.file_path;
	await context.processExport('id', 'host', { withOwnership });
	assert.equal(writes, 2);
});

test('an unexpected filesystem error preserves the export and its notification attempt', async () => {
	const row = { _id: 'id', status: 'ready', user_email: 'test@example.invalid', file_path: '/mock/archive.zip', expires_at: new Date(Date.now() + 60_000) };
	const unavailable = Object.assign(new Error('Temporary storage error'), { code: 'EIO' });
	const context = load(['hasExportArchive', 'processExport'], {
		ACTIVE_STATUSES: ['pending', 'processing'],
		Export: { findOneAndUpdate: () => query(row), updateOne: async () => assert.fail('transient storage failure wrote export state') },
		sendExportReadyEmail: async () => assert.fail('an inaccessible archive was emailed'),
		fs: { promises: { stat: async () => { throw unavailable; } } },
	});
	await assert.rejects(context.processExport('id', 'host'), { code: 'EIO' });
});

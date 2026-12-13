import { beforeEach as beforeProject, afterEach as afterProject } from 'node:test';
import { mockActiveProject } from './helpers/active-project.js';
let restoreProject;
beforeProject(() => { restoreProject = mockActiveProject(); });
afterProject(() => { restoreProject(); });
import { beforeEach as beforeAccountWork, afterEach as afterAccountWork } from 'node:test';
import { mockTenantWork } from './helpers/tenant-work.js';
let restoreAccountWork;
beforeAccountWork(() => { restoreAccountWork = mockTenantWork(); });
afterAccountWork(() => { restoreAccountWork(); });
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import config from '../config.js';
import { AuditLog } from '../model/audit_log.js';
import { emailTools } from '../apps/mcp/tools/emails.js';
import { GraphLink } from '../model/graph_link.js';
import { Email } from '../model/email.js';
import { Tenant } from '../modules/tenancy.js';
import { Project } from '../model/project.js';
import { getCache } from '../modules/cache.js';
import { applyProjectEmailFilterToInbox, getEmail, getEmailThread, ingestEmail, listEmailPage, listEmails, matchesEmailFilter, parseEmailInput, parseForwardedEmailInput, updateEmail } from '../services/email_ingest_service.js';

describe('Email ingest storage service', () => {
	const originalEmailFindOne = Email.findOne;
	const originalEmailCreate = Email.create;
	const originalEmailUpsert = Email.findOneAndUpdate;
	const originalEmailFind = Email.find;
	const originalEmailUpdateOne = Email.updateOne;
	const originalGraphLinkBulkWrite = GraphLink.bulkWrite;
	const originalAdapter = config.socketIO.adapter;

	beforeEach(() => {
		config.socketIO.adapter = 'memory';
		Email.findOne = () => ({ lean: async () => null });
		Email.findOneAndUpdate = async (_filter, update) => ({ value: await Email.create({ ...update.$set, ...update.$setOnInsert }), lastErrorObject: { updatedExisting: false } });
		Email.find = () => ({
			select: () => ({
				lean: async () => [],
			}),
		});
		Email.updateOne = async () => ({ matchedCount: 1 });
		GraphLink.bulkWrite = async () => ({ upsertedCount: 0 });
	});

	afterEach(() => {
		config.socketIO.adapter = originalAdapter;
		Email.findOne = originalEmailFindOne;
		Email.create = originalEmailCreate;
		Email.findOneAndUpdate = originalEmailUpsert;
		Email.find = originalEmailFind;
		Email.updateOne = originalEmailUpdateOne;
		GraphLink.bulkWrite = originalGraphLinkBulkWrite;
	});

	it('matches project email filter rules by sender or subject', () => {
		const filter = 'spam@bad.com\n@noisy.com\nsubject: status update';

		assert.equal(matchesEmailFilter(filter, ['spam@bad.com']), true);
		assert.equal(matchesEmailFilter(filter, ['hello@noisy.com']), true);
		assert.equal(matchesEmailFilter(filter, { from: ['friend@example.com'], subject: 'Weekly status update' }), true);
		assert.equal(matchesEmailFilter(filter, { from: ['friend@example.com'], subject: 'Other' }), false);
		assert.equal(matchesEmailFilter('', ['spam@bad.com']), false);
	});

	it('normalizes parsed email input', async () => {
		const normalized = await parseEmailInput({
			parsed_email: {
				message_id: '<Message-1@Example.com>',
				from: 'Sender <sender@example.com>',
				to: 'Team <team@example.com>',
				subject: 'Stored',
				html: '<p>Hello <strong>mail</strong></p>',
			},
		});

		assert.equal(normalized.message_id, 'message-1@example.com');
		assert.deepEqual(normalized.from, ['sender@example.com']);
		assert.deepEqual(normalized.to, ['team@example.com']);
		assert.equal(normalized.text_content, 'Hello mail');
		assert.match(normalized.html_content, /<p>Hello <strong>mail<\/strong><\/p>/);
	});

	it('preserves literal angle brackets in imported attachment text', async () => {
		const content = 'Sender <sender@example.com> wrote code with List<T>';
		const normalized = await parseEmailInput({ parsed_email: {
			attachments: [{ filename: 'message.txt', contentType: 'text/plain', content: Buffer.from(content) }],
		} });
		assert.equal(normalized.attachment_text_content, content);
	});

	it('uses normalized MIME types and sniffs generic attachments before choosing an extractor', async (t) => {
		const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-attachment-'));
		const originalPath = process.env.PATH;
		t.after(async () => {
			process.env.PATH = originalPath;
			await rm(directory, { recursive: true, force: true });
		});
		await writeFile(path.join(directory, 'pdftotext'), `#!${process.execPath}\nprocess.stdout.write("PDF text");`, { mode: 0o755 });
		process.env.PATH = directory + path.delimiter + originalPath;
		const normalized = await parseEmailInput({ attachments: [
			{ contentType: '  Application/PDF ; name=report.pdf', content: 'declared pdf' },
			{ content_type: 'APPLICATION/OCTET-STREAM; name=file', content: '%PDF-1.4\n' },
			{ content_type: 'application/octet-stream', content: 'ordinary text' },
			{ contentType: 'application/octet-stream', content: Buffer.from([0, 1, 2, 3]) },
			{ contentType: 'APPLICATION/ZIP; name=archive.zip', content: 'ignored' },
		] });
		assert.equal(normalized.attachment_text_content, 'PDF text\n\nPDF text\n\nordinary text');
	});

	it('normalizes forwarded email input without attachment extraction', () => {
		const normalized = parseForwardedEmailInput({
			messageId: '<forwarded@example.com>',
			from: 'Sender <sender@example.com>',
			to: 'Project <project@example.com>',
			subject: 'Forwarded',
			html: '<p>Forwarded body</p>',
			attachments: [{ filename: 'ignored.txt', content: 'ignored' }],
		});

		assert.equal(normalized.message_id, 'forwarded@example.com');
		assert.deepEqual(normalized.from, ['sender@example.com']);
		assert.deepEqual(normalized.to, ['project@example.com']);
		assert.equal(normalized.text_content, 'Forwarded body');
		assert.equal(normalized.attachment_text_content, '');
	});

	it('stores email without triage or reply fields', async () => {
		let createdPayload = null;
		Email.create = async (payload) => {
			createdPayload = payload;
			return { _id: { toString: () => 'email-1' }, ...payload };
		};

		await ingestEmail('507f1f77bcf86cd799439012', 'host-1', {
			project: '507f1f77bcf86cd799439011',
			mailbox: 'inbox',
			labels: ['Needs Review'],
			parsed_email: {
				message_id: '<stored@example.com>',
				from: 'sender@example.com',
				to: 'project@example.com',
				subject: 'Stored',
				text: 'Stored body',
			},
		}, { skipSideEffects: true });

		assert.equal(createdPayload.project, '507f1f77bcf86cd799439011');
		assert.equal(createdPayload.mailbox, 'inbox');
		assert.deepEqual(createdPayload.labels, ['needs-review']);
	});
	it('atomically upserts a broadcast independently in each tenant without replica reads', async () => {
		const docs = new Map();
		Email.findOne = () => { throw new Error('dedup must not read a replica'); };
		Email.findOneAndUpdate = async (filter, update, options) => {
			assert.deepEqual(Object.keys(filter).sort(), ['host_id', 'message_id', 'project']);
			assert.equal(options.upsert, true);
			assert.equal(options.includeResultMetadata, true);
			const key = JSON.stringify(filter);
			const existing = docs.get(key);
			const value = { _id: existing?._id || `email-${docs.size}`, ...update.$setOnInsert, ...existing, ...update.$set };
			docs.set(key, value);
			return { value, lastErrorObject: { updatedExisting: !!existing } };
		};
		const data = { project: '507f1f77bcf86cd799439011', parsed_email: { message_id: '<broadcast@example.com>', text: 'Broadcast' } };
		const results = await Promise.all(['host-1', 'host-2', 'host-1'].map((host) => ingestEmail('507f1f77bcf86cd799439012', host, data, { skipSideEffects: true })));
		assert.equal(docs.size, 2);
		assert.equal(results[0]._id, results[2]._id);
		assert.notEqual(results[0]._id, results[1]._id);
	});

	it('keeps the entire original message and version when a partial retry arrives', async (t) => {
		const project = '507f1f77bcf86cd799439011';
		const saved = { _id: 'email-1', project, mailbox: 'archived', in_trash: false, labels: ['keep'], owner: 'original', is_indexed: true, text_content: 'Saved', updatedAt: new Date(100) };
		Email.findOneAndUpdate = originalEmailUpsert;
		t.mock.method(Email.collection, 'findOneAndUpdate', async (filter, update, options) => {
			assert.equal(String(filter.project), project);
			assert.deepEqual(Object.keys(update), ['$setOnInsert']);
			assert.equal(update.$setOnInsert.createdAt.getTime(), update.$setOnInsert.updatedAt.getTime());
			assert.equal(update.$setOnInsert.text_content, '');
			assert.equal(options.upsert, true);
			return { value: { ...saved }, lastErrorObject: { updatedExisting: true } };
		});
		const index = t.mock.fn();
		const email = await ingestEmail('507f1f77bcf86cd799439012', 'host-1', { project, labels: ['Fresh'], parsed_email: { message_id: '<retry@example.com>', subject: 'Retry' } }, { indexEmailFn: index });
		assert.deepEqual(email, saved);
		assert.equal(index.mock.callCount(), 0);
	});

	it('reports a content-hash duplicate stored in another project without changing it', async (t) => {
		t.mock.method(Email, 'init', async () => {});
		Email.findOneAndUpdate = async (query, update) => {
			assert.deepEqual(query, { host_id: 'host-1', raw_hash: 'hash' });
			assert.deepEqual(Object.keys(update), ['$setOnInsert']);
			return { value: { _id: 'email-other', project: '507f1f77bcf86cd7994390ff' }, lastErrorObject: { updatedExisting: true } };
		};
		Email.create = async () => assert.fail('must not create a duplicate');
		await assert.rejects(ingestEmail('507f1f77bcf86cd799439012', 'host-1', { project: '507f1f77bcf86cd799439011', parsed_email: { raw_hash: 'hash', subject: 'Dup', text: 'Body' } }, { skipSideEffects: true }), (err) => err.code === 'email_already_exists' && err.status === 409);
	});

	it('maps a tenant Message-ID conflict without an in-transaction fallback read', async () => {
		let calls = 0;
		Email.findOneAndUpdate = async (filter) => {
			assert.equal(filter.host_id, 'host-1');
			calls++;
			throw Object.assign(new Error('duplicate'), { code: 11000, keyPattern: { host_id: 1, message_id: 1 } });
		};
		const data = { project: '507f1f77bcf86cd799439011', parsed_email: { message_id: 'race@example.com', text: 'Race' } };
		await assert.rejects(ingestEmail('507f1f77bcf86cd799439012', 'host-1', data, { skipSideEffects: true }), (err) => err.code === 'email_already_exists' && err.status === 409);
		assert.equal(calls, 1);
		Email.findOneAndUpdate = async () => { throw Object.assign(new Error('unrelated index'), { code: 11000, keyPattern: { message_id: 1 } }); };
		await assert.rejects(ingestEmail('507f1f77bcf86cd799439012', 'host-1', data, { skipSideEffects: true }), /unrelated index/);
	});

	it('atomically inserts raw email without a Message-ID by tenant and hash', async (t) => {
		t.mock.method(Email, 'init', async () => {});
		const project = '507f1f77bcf86cd799439011';
		const raw_email = 'From: a@example.com\r\nSubject: Hello\r\n\r\nBody';
		const docs = new Map();
		Email.findOne = () => assert.fail('no pre-read');
		Email.findOneAndUpdate = async (query, update, options) => {
			assert.deepEqual(Object.keys(query).sort(), ['host_id', 'raw_hash']);
			assert.match(query.raw_hash, /^[a-f0-9]{64}$/);
			assert.equal(update.$setOnInsert.raw_hash_guard, true);
			assert.equal(options.timestamps, false);
			assert.equal(options.upsert, true);
			const key = JSON.stringify(query);
			const existing = docs.get(key);
			const value = existing || { _id: String(docs.size), ...update.$setOnInsert };
			docs.set(key, value);
			return { value, lastErrorObject: { updatedExisting: !!existing } };
		};
		const ingest = (host) => ingestEmail('507f1f77bcf86cd799439012', host, { project, raw_email }, { skipSideEffects: true });
		const rows = await Promise.all(['host-1', 'host-1', 'host-2'].map(ingest));
		assert.equal(rows[0]._id, rows[1]._id);
		assert.notEqual(rows[0]._id, rows[2]._id);
		Email.findOneAndUpdate = async () => { throw Object.assign(new Error('duplicate'), { code: 11000, keyPattern: { host_id: 1, raw_hash: 1 } }); };
		await assert.rejects(ingest('host-1'), { code: 'email_already_exists', status: 409 });
	});

	it('links late parents to all existing children in one batch and prunes only generated edges on edits', async () => {
		const project = '507f1f77bcf86cd799439011';
		const ctx = { skipSideEffects: true };
		const children = [{ _id: 'first', owner: 'owner1' }, { _id: 'second', owner: 'owner2' }];
		const lookups = [];
		const batches = [];
		Email.create = async (payload) => ({ ...payload, _id: 'parent' });
		Email.find = (query) => ({ select: (fields) => ({ lean: async () => {
			lookups.push({ query, fields });
			return query.message_id ? [{ _id: 'grandparent' }] : children;
		} }) });
		GraphLink.bulkWrite = async (ops, options) => { batches.push({ ops, options }); return {}; };
		const parent = await ingestEmail('owner', 'host-1', { project, parsed_email: { message_id: '<Parent>', text: 'Late' } }, ctx);
		assert.equal(parent.link_warning, undefined);
		const scope = { host_id: 'host-1', in_trash: { $ne: true }, _id: { $ne: 'parent' } };
		assert.deepEqual(lookups, [{ query: { ...scope, $or: [{ references: 'parent' }, { in_reply_to: 'parent' }] }, fields: '_id owner' }]);
		const pair = { host_id: 'host-1', source_type: 'emails', target_type: 'emails' };
		assert.equal(batches.length, 1);
		assert.deepEqual(batches[0].options, { session: 'unit-session', ordered: false, throwOnValidationError: true });
		assert.equal(batches[0].ops.length, 2);
		for (const [i, { updateOne }] of batches[0].ops.entries()) {
			assert.deepEqual(updateOne.filter, { ...pair, source_id: 'parent', target_id: children[i]._id });
			assert.equal(updateOne.upsert, true);
			assert.equal(updateOne.timestamps, false);
			assert.deepEqual(Object.keys(updateOne.update), ['$setOnInsert']);
			assert.equal(updateOne.update.$setOnInsert.owner, children[i].owner);
			assert.equal(updateOne.update.$setOnInsert.auto_thread, true);
		}
		Email.findOne = () => ({ lean: async () => parent });
		Email.findOneAndUpdate = async (_query, update) => Object.assign(parent, update.$set);
		await updateEmail('host-1', parent._id, { references: ['grandparent'], in_reply_to: '<GRANDPARENT>' }, ctx);
		assert.deepEqual(lookups[1].query.message_id.$in, ['grandparent']);
		assert.deepEqual(batches[1].ops[0].updateOne.filter, { ...pair, source_id: 'grandparent', target_id: 'parent' });
		const generated = { ...pair, label: 'thread', auto_thread: true };
		assert.deepEqual(batches[1].ops[1].deleteMany.filter, { ...generated, target_id: 'parent', source_id: { $nin: ['grandparent'] } });
		await updateEmail('host-1', parent._id, { references: [], in_reply_to: '', message_id: '' }, ctx);
		assert.deepEqual(batches[2].ops.map(({ deleteMany }) => deleteMany.filter), [
			{ ...generated, target_id: 'parent', source_id: { $nin: [] } },
			{ ...generated, source_id: 'parent', target_id: { $nin: [] } },
		]);
		await updateEmail('host-1', parent._id, { subject: 'No thread edits' }, ctx);
		assert.equal(batches.length, 3);
		assert.equal(lookups.length, 2);
	});

	it('skips stale thread changes when a newer header edit wins before link publication', async () => {
		const email = { _id: 'child', project: '507f1f77bcf86cd799439011', references: ['old'] };
		Email.findOne = () => ({ lean: async () => email });
		Email.findOneAndUpdate = async (_filter, update) => ({ ...email, ...update.$set });
		Email.find = () => ({ select: () => ({ lean: async () => [{ _id: 'parent' }] }) });
		let guard, options, writes = 0;
		Email.updateOne = async (filter, update, opts) => {
			guard = filter;
			options = opts;
			return { matchedCount: 0 };
		};
		GraphLink.bulkWrite = async () => { writes++; };
		const saved = await updateEmail('host-1', 'child', { references: ['intermediate'] }, { skipSideEffects: true });
		assert.deepEqual(guard.references, ['intermediate']);
		assert.deepEqual(options, { session: 'unit-session', timestamps: false });
		assert.equal(writes, 0);
		assert.equal(saved.link_warning, undefined);
	});

	it('reuses the rendered update and traverses only thread fields from the saved root, preserving warnings', async (t) => {
		const db = Email.db;
		t.after(() => { Email.db = db; });
		Email.db = { readyState: 1 };
		t.mock.method(getCache(), 'invalidateScope', async () => {});
		const email = { _id: 'root', project: '507f1f77bcf86cd799439011', subject: 'Saved', message_id: 'root', createdAt: new Date(1) };
		let reads = 0;
		Email.findOne = () => ({ lean: async () => { reads++; return email; } });
		Email.findOneAndUpdate = async (_query, update) => ({ ...email, ...update.$set });
		const projections = [];
		Email.find = (query) => ({
			select(fields) { if (query._id.$nin) projections.push(fields); return this; },
			lean: async () => projections.length === 1 ? [{ _id: 'reply', message_id: 'child', references: ['root', 'older'], createdAt: new Date(2) }] : [],
		});
		let attempts = 0;
		GraphLink.bulkWrite = async () => { attempts++; throw new Error('link unavailable'); };
		const result = await updateEmail('host-1', 'root', { references: ['older'] }, { returnRealtimePayload: true, indexEmailFn: async () => {} });
		assert.equal(reads, 1);
		assert.equal(attempts, 2);
		assert.match(result.link_warning, /Email saved/);
		assert.match(result.html, /Saved/);
		assert.equal(result.is_indexed, true);
		assert.deepEqual(result.thread_identifiers, ['child', 'root', 'older']);
		assert.deepEqual(result.thread_source_ids, ['reply', 'root']);
		assert.deepEqual(projections, Array(2).fill('_id message_id references in_reply_to createdAt updatedAt'));
	});

	it('retries thread linking after save and preserves the actual index outcome in compact receipts', async (t) => {
		t.mock.method(AuditLog, 'create', async () => {});
		t.mock.method(getCache(), 'invalidateScope', async () => {});
		const project = '507f1f77bcf86cd799439011';
		const owner = '507f1f77bcf86cd799439012';
		Email.find = (query) => ({ select: () => ({ lean: async () => query.message_id ? [{ _id: 'parent' }] : [] }) });
		Email.create = async (payload) => ({ ...payload, _id: '507f1f77bcf86cd799439013' });
		for (const persistent of [true, false]) {
			let links = 0;
			let indexed = 0;
			GraphLink.bulkWrite = async () => {
				if (++links === 1 || persistent) throw new Error('private link failure');
				return { upsertedCount: 1 };
			};
			const indexEmailFn = async () => { indexed++; if (!persistent) throw new Error('index unavailable'); };
			const api = { post: async (_url, data) => ({ email: await ingestEmail(owner, 'host-1', data, { indexEmailFn }) }) };
			const result = await emailTools(api, project, 5).ingest_email.handler({ parsed_email: { message_id: 'reply', references: ['parent'], text: 'Reply' } });
			const receipt = result.structuredContent.data;
			assert.equal(links, 2);
			assert.equal(indexed, 1);
			assert.equal(receipt.search_pending, !persistent);
			if (persistent) assert.match(receipt.link_warning, /Email saved/);
			else assert.equal(receipt.link_warning, undefined);
			assert.doesNotMatch(JSON.stringify(receipt), /private link failure/);
		}
	});

	it('only trashes and indexes unchanged, still-matching inbox rows', async (t) => {
		t.mock.method(getCache(), 'invalidateScope', async () => {});
		const project = '507f1f77bcf86cd799439011';
		const saved = ['unchanged', 'archived', 'edited', 'relabeled', 'new-version'].map((_id) => ({ _id, from: ['sender@example.com'], subject: 'Noise', labels: ['keep'], updatedAt: new Date(100) }));
		const inbox = { host_id: 'host-1', project, mailbox: 'inbox', in_trash: { $ne: true } };
		Project.findOne = () => ({ select: () => ({ lean: async () => ({ _id: project, email_filter: 'subject:noise' }) }) });
		Email.find = (query) => {
			assert.deepEqual(query, inbox);
			return { select: () => ({ lean: async () => saved }) };
		};
		const current = saved.map((doc) => ({ ...inbox, ...doc }));
		current[1].mailbox = 'archived';
		current[2].subject = 'Important';
		current[3].labels = ['new'];
		current[4].updatedAt = new Date(101);
		Email.findOneAndUpdate = (query, update, options) => ({ lean: async () => {
			assert.equal(options.returnDocument, 'after');
			const row = current.find((row) => row._id === query._id);
			assert.deepEqual(query, { ...inbox, ...saved.find((doc) => doc._id === row._id) });
			if (Object.keys(query).some((key) => row[key] !== query[key] && key !== 'in_trash')) return null;
			return Object.assign(row, update.$set);
		} });
		const indexed = [];
		const result = await applyProjectEmailFilterToInbox('host-1', project, { indexEmailsFn: async (_host, _type, docs) => { indexed.push(...docs); } });
		assert.deepEqual(result, { project, filter_configured: true, processed: 5, matched: 5, moved: 1, email_ids: ['unchanged'] });
		assert.deepEqual(indexed, [current[0]]);
		assert.deepEqual(current.map((row) => row.labels), [[], ['keep'], ['keep'], ['new'], ['keep']]);
	});

	it('fences publication so a deactivated destination project inserts nothing', async () => {
		const projectFindOneAndUpdate = Project.findOneAndUpdate;
		const projectUpdateOne = Project.updateOne;
		try {
			// Accept the lease acquisition but reject the in-transaction fence, as if
			// the project was deactivated after the lease was accepted.
			Project.findOneAndUpdate = (filter) => {
				const holdsLease = Object.keys(filter).some((key) => key.startsWith('active_work.'));
				return { select() { return this; }, read() { return this; }, lean: async () => (holdsLease ? null : { _id: filter._id }) };
			};
			Project.updateOne = async () => ({ matchedCount: 1, modifiedCount: 1 });
			let inserts = 0;
			Email.findOneAndUpdate = async () => { inserts++; return { value: { _id: 'email-1' }, lastErrorObject: { updatedExisting: false } }; };
			await assert.rejects(
				ingestEmail('507f1f77bcf86cd799439012', 'host-1', { project: '507f1f77bcf86cd799439011', parsed_email: { message_id: 'fence@example.com', text: 'Body' } }, { skipSideEffects: true }),
				(err) => err.code === 'project_not_found',
			);
			assert.equal(inserts, 0);
		} finally {
			Project.findOneAndUpdate = projectFindOneAndUpdate;
			Project.updateOne = projectUpdateOne;
		}
	});

	it('reuses the owning queue transaction so the fence and the upsert share one session', async () => {
		const projectFindOneAndUpdate = Project.findOneAndUpdate;
		const projectUpdateOne = Project.updateOne;
		try {
			const session = { owner: 'job-claim' };
			const sessions = [];
			Project.findOneAndUpdate = (filter, update, options) => {
				if (options?.session) sessions.push(options.session);
				return { select() { return this; }, read() { return this; }, lean: async () => ({ _id: filter._id }) };
			};
			Project.updateOne = async () => ({ matchedCount: 1, modifiedCount: 1 });
			Email.findOneAndUpdate = async (filter, update, options) => {
				sessions.push(options.session);
				return { value: { _id: 'email-1' }, lastErrorObject: { updatedExisting: false } };
			};
			const ctx = { skipSideEffects: true, withOwnership: async (callback) => callback(session) };
			await ingestEmail('507f1f77bcf86cd799439012', 'host-1', { project: '507f1f77bcf86cd799439011', parsed_email: { message_id: 'queue@example.com', text: 'Body' } }, ctx);
			assert.ok(sessions.length >= 2, 'fence and upsert each ran in a session');
			assert.ok(sessions.every((seen) => seen === session), 'fence and upsert shared the owning session');
		} finally {
			Project.findOneAndUpdate = projectFindOneAndUpdate;
			Project.updateOne = projectUpdateOne;
		}
	});

	it('listEmails groups threads on slim rows and loads full documents only for the page', async () => {
		const at = (n) => new Date(1000000 - n * 1000);
		const slimRows = [
			{ _id: 'a2', message_id: 'a2', in_reply_to: 'a1', references: ['a1'], createdAt: at(0), updatedAt: at(0) },
			{ _id: 'b1', message_id: 'b1', createdAt: at(1), updatedAt: at(1) },
			{ _id: 'a1', message_id: 'a1', createdAt: at(2), updatedAt: at(2) },
			{ _id: 'c1', message_id: 'c1', createdAt: at(3), updatedAt: at(3) },
		];
		const selects = [];
		const fullLoads = [];
		Email.find = (filter) => {
			if (filter._id) {
				fullLoads.push(filter._id.$in);
				return { lean: async () => filter._id.$in.map((id) => ({ _id: id, subject: `full-${id}`, text_content: 'body' })) };
			}
			const query = { select(fields) { selects.push(fields); return query; }, sort: () => query, lean: async () => slimRows };
			return query;
		};
		const page = await listEmails('host-1', 'project-1', { limit: 2 });
		assert.deepEqual(page.map((email) => email._id), ['a2', 'b1']);
		assert.equal(page[0].subject, 'full-a2');
		assert.equal(page[0].thread_latest._id, 'a2');
		assert.equal(page[1].thread_latest._id, 'b1');
		assert.equal(selects.length, 2);
		assert.deepEqual(fullLoads, [['a2', 'b1']]);
		const second = await listEmails('host-1', 'project-1', { limit: 2, offset: 2 });
		assert.deepEqual(second.map((email) => email._id), ['c1']);
		assert.equal((await listEmails('host-1', 'project-1', { limit: 100000 })).length, 3);
	});
	it('expands cumulative references in batches without fetching the same body twice', async () => {
		const mail = Array.from({ length: 100 }, (_, index) => ({
			_id: `doc-${index}`,
			message_id: `message-${index}`,
			references: Array.from({ length: index }, (_, earlier) => `message-${earlier}`),
			in_reply_to: index > 0 ? `message-${index - 1}` : '',
			createdAt: new Date(index * 1000),
		}));
		const outside = [
			{ ...mail[1], host_id: 'other-host', _id: 'other-host' },
			{ ...mail[2], in_trash: true, _id: 'trashed' },
		];
		const persisted = [...mail.map((doc) => ({ ...doc, host_id: 'host-1' })), ...outside];
		const queries = [];
		let loaded = 0;
		Email.findOne = (query) => ({ lean: async () => persisted.find((doc) => doc._id === query._id && doc.host_id === query.host_id && doc.in_trash !== true) });
		Email.find = (query) => ({ lean: async () => {
			queries.push(query);
			const matches = persisted.filter((doc) => doc.host_id === query.host_id && doc.in_trash !== true && !query._id.$nin.includes(doc._id)
				&& query.$or.some((clause) => Object.entries(clause).some(([key, filter]) => [doc[key]].flat().some((value) => filter.$in.includes(value)))));
			loaded += matches.length;
			return matches;
		} });
		const thread = await getEmailThread('host-1', 'doc-0', { order: 'desc' });
		assert.deepEqual(thread.map((doc) => doc._id), mail.map((doc) => doc._id).reverse());
		assert.equal(queries.length, 2);
		assert.equal(loaded, 99);
		assert.deepEqual(await getEmailThread('host-1', 'trashed'), []);
	});

	it('MCP merges indexed mailbox cursors and stops at the requested page across older bridges', async (t) => {
		let retainCursor = false;
		let listRevision = 0;
		const cache = new Map();
		t.mock.method(getCache(), 'get', async (key) => cache.get(key));
		t.mock.method(getCache(), 'set', async (key, value) => {
			if (retainCursor) cache.set(key, value);
			return retainCursor;
		});
		t.mock.method(Tenant, 'findOne', (filter, projection) => {
			assert.deepEqual(filter, { host_id: 'host-1' });
			assert.equal(projection, 'email_list_revision');
			return { lean: async () => ({ email_list_revision: listRevision }) };
		});
		Email.findOne = (filter, projection) => ({
			sort(order) {
				assert.deepEqual(order, { updatedAt: -1, _id: -1 });
				return this;
			},
			lean: async () => {
				assert.equal(projection, '_id updatedAt');
				assert.equal(filter.host_id, 'host-1');
				return filter.in_trash ? docs.find((row) => row.in_trash) : docs[0];
			},
		});
		const docs = Array.from({ length: 1000 }, (_, index) => ({ _id: `doc-${index}`, subject: `Email ${index}`, message_id: `m${index}`, createdAt: new Date(1000 - index), text_content: 'private body', attachment_text_content: 'private attachment' }));
		docs[0].references = ['missing-root'];
		docs[1].references = ['other-root'];
		docs[999].references = ['missing-root', 'other-root'];
		docs[3].updatedAt = docs[3].createdAt;
		delete docs[3].createdAt;
		let consumed = 0;
		let closed = 0;
		let snapshotReads = 0;
		let snapshotClosed = 0;
		const scoutQueries = [];
		Email.find = (filter, projection) => {
			if (filter._id?.$in) {
				assert.match(projection, /subject/);
				assert.ok(filter._id.$in.length <= 5);
				return { lean: async () => docs.filter((row) => filter._id.$in.includes(row._id)) };
			}
			if (!('_id' in filter) && !('createdAt' in filter)) {
				assert.doesNotMatch(projection, /text_content|subject|mailbox/);
				return { limit(n) { return { lean: () => ({ cursor: () => ({
					async close() { snapshotClosed++; },
					async *[Symbol.asyncIterator]() {
						for (const doc of docs.slice(0, n)) {
							snapshotReads++;
							yield doc;
						}
					},
				}) }) }; } };
			}
			if (!filter._id) {
				assert.equal(filter.host_id, 'host-1');
				assert.equal(filter.project, '507f1f77bcf86cd799439011');
				assert.equal(filter.in_trash, false);
				assert.doesNotMatch(projection, /text_content|subject|mailbox/);
				const rows = docs.filter((doc) => filter.createdAt ? doc.createdAt : !doc.createdAt && (filter.updatedAt ? doc.updatedAt : !doc.updatedAt));
				let index = 0;
				const query = {
					sort(sort) { assert.deepEqual(sort, { createdAt: -1, updatedAt: -1, _id: -1 }); return query; },
					lean: () => query,
					cursor: ({ batchSize }) => {
						assert.ok(batchSize === 5 || batchSize === 6);
						return {
							async close() { closed++; },
							async next() {
								const doc = rows[index++];
								if (doc) consumed++;
								return doc;
							},
						};
					},
				};
				return query;
			}
			const matches = docs.filter((doc) => !filter._id.$nin.includes(doc._id)
				&& filter.$or.some((clause) => Object.entries(clause).some(([key, criteria]) => [doc[key]].flat().some((value) => criteria.$in.includes(value)))));
			const query = { select(fields) { scoutQueries.push(fields); return query; }, lean: async () => matches };
			return query;
		};
		const project = '507f1f77bcf86cd799439011';
		const first = await listEmails('host-1', project, { mcp: true, limit: 5 });
		assert.deepEqual(first.map((email) => email._id), ['doc-0', 'doc-2', 'doc-3', 'doc-4', 'doc-5']);
		assert.ok(first.every((email) => email.thread_latest_id === email._id && !Object.hasOwn(email, 'text_content') && !Object.hasOwn(email, 'attachment_text_content')));
		assert.equal(consumed, 6);
		assert.equal(closed, 3);
		assert.equal(scoutQueries.length, 3);
		const second = await listEmails('host-1', project, { mcp: true, limit: 5, page: 2 });
		assert.deepEqual(second.map((email) => email._id), ['doc-6', 'doc-7', 'doc-8', 'doc-9', 'doc-10']);
		assert.ok(scoutQueries.every((fields) => !fields.includes('text_content')));

		const v5 = await listEmailPage('host-1', project, { userId: 'reader', limit: 5 });
		assert.equal(snapshotClosed, 1);
		await listEmailPage('host-1', project, { userId: 'reader', limit: 5, page: 2 });
		assert.equal(snapshotReads, 513, 'a large list stops the snapshot probe at the row cap');
		assert.deepEqual(v5.emails.map(({ _id }) => _id), first.map(({ _id }) => _id));
		assert.equal(v5.emails[2].updatedAt.getTime(), docs[3].updatedAt.getTime());
		docs[0].references.push('x'.repeat(256 * 1024));
		await listEmailPage('host-1', project, { userId: 'reader', limit: 5 });
		assert.equal(snapshotReads, 514);
		assert.equal(snapshotClosed, 2);
		assert.deepEqual({ has_more: v5.has_more, next_page: v5.next_page, next_cursor: v5.next_cursor }, { has_more: true, next_page: 2, next_cursor: null });

		docs[0].references.pop();
		retainCursor = true;
		const options = { userId: 'reader', limit: 5 };
		const large = await listEmailPage('host-1', project, options);
		assert.ok(large.next_cursor);
		const resume = { ...options, cursor: large.next_cursor };
		const bridge = docs.at(-1);
		bridge.in_trash = true;
		bridge.updatedAt = new Date(2000);
		const visitedBeforeResume = consumed;
		await assert.rejects(listEmailPage('host-1', project, resume), { code: 'invalid_email_cursor', status: 409 });
		assert.equal(consumed, visitedBeforeResume, 'reject without seeking the stale thread cursor');
		docs.pop();
		listRevision++;
		await assert.rejects(listEmailPage('host-1', project, resume), { code: 'invalid_email_cursor', status: 409 });
		assert.equal(consumed, visitedBeforeResume, 'purge revision also invalidates the cursor after the trashed row disappears');

	});

	it('MCP email continuations keep grouped ordering, dates and scope and reject changed or expired snapshots', async (t) => {
		const cache = new Map();
		t.mock.method(getCache(), 'get', async (key) => cache.get(key));
		t.mock.method(getCache(), 'set', async (key, value) => { cache.set(key, value); return true; });

		const host = 'host-1';
		const project = '507f1f77bcf86cd799439011';
		const otherProject = '507f1f77bcf86cd799439012';
		const opts = { userId: 'reader-1', limit: 1 };
		const at = (n) => new Date(n * 1000);
		const active = { host_id: host, project, in_trash: false };
		const inbox = [
			{ ...active, _id: 'a', subject: 'Current', message_id: 'a', references: ['root'], createdAt: at(3), updatedAt: at(4) },
			{ ...active, _id: 'b', subject: 'Legacy', message_id: 'b', references: ['other'], updatedAt: at(2) },
			{ ...active, _id: 'c', message_id: 'c', updatedAt: at(2) },
			{ ...active, _id: 'd', message_id: 'd' },
			{ ...active, _id: 'x', references: ['root', 'other'], createdAt: at(0) },
			{ ...active, project: otherProject, _id: 'outside', references: ['c'], createdAt: at(5) },
			{ ...active, in_trash: true, _id: 'trash', references: ['c'], createdAt: at(6) },
		];
		Email.find = (query, projection) => {
			const { _id, ...scope } = query;
			assert.deepEqual(scope, { host_id: host, project, in_trash: false });
			assert.doesNotMatch(projection, /text_content|html_content/);
			const matching = inbox.filter((row) => Object.entries(scope).every(([field, value]) => row[field] === value));
			if (_id) {
				assert.equal(_id.$in.length, 1);
				assert.match(projection, /subject/);
				return { lean: async () => matching.filter((row) => _id.$in.includes(row._id)) };
			}
			assert.doesNotMatch(projection, /subject|from|\bto\b|labels|mailbox/);
			return { limit(n) {
				assert.equal(n, 513);
				return { lean: () => ({ cursor: () => ({
					async *[Symbol.asyncIterator]() { yield* matching.map((row) => Object.fromEntries(projection.split(' ').map((key) => [key, row[key]]))); },
				}) }) };
			} };
		};
		const first = await listEmailPage(host, project, opts);
		assert.deepEqual(first.emails.map(({ _id, createdAt, updatedAt }) => [_id, createdAt, updatedAt]), [['a', at(3), at(4)]]);
		assert.equal(first.has_more, true);
		assert.equal(first.next_page, null);
		const second = await listEmailPage(host, project, { ...opts, cursor: first.next_cursor });
		assert.deepEqual(second.emails.map(({ _id, createdAt, updatedAt }) => [_id, createdAt, updatedAt]), [['c', undefined, at(2)]]);
		const third = await listEmailPage(host, project, { ...opts, cursor: second.next_cursor });
		assert.deepEqual(third.emails.map(({ _id }) => _id), ['d']);
		assert.equal(third.has_more, false);
		assert.equal(third.next_cursor, null);
		assert.equal(third.next_page, null);

		const invalid = { code: 'invalid_email_cursor', status: 409 };
		const resume = { ...opts, cursor: first.next_cursor };
		await assert.rejects(listEmailPage(host, project, { ...resume, userId: 'reader-2' }), invalid);
		await assert.rejects(listEmailPage('other-host', project, resume), invalid);
		await assert.rejects(listEmailPage(host, otherProject, resume), invalid);
		await assert.rejects(listEmailPage(host, project, { ...resume, limit: 2 }), invalid);
		await assert.rejects(listEmailPage(host, project, { ...resume, page: 2 }), { code: 'invalid_email_cursor', status: 400 });

		const bridge = inbox[4];
		bridge.references.pop();
		await assert.rejects(listEmailPage(host, project, resume), invalid);
		bridge.references.push('other');
		inbox.push({ ...active, _id: 'added', message_id: 'a-new-backdated-email' });
		await assert.rejects(listEmailPage(host, project, resume), invalid);
		inbox.pop();
		inbox[2].in_trash = true;
		await assert.rejects(listEmailPage(host, project, resume), invalid);
		inbox[2].in_trash = false;
		inbox[2].updatedAt = at(10);
		await assert.rejects(listEmailPage(host, project, resume), invalid);
		inbox[2].updatedAt = at(2);
		cache.get(`email-list:v5:${first.next_cursor}`).expiresAt = 0;
		await assert.rejects(listEmailPage(host, project, resume), invalid);
	});

	it('hydrates five display rows per cursor page and rejects a changed row during hydration', async (t) => {
		const cache = new Map();
		t.mock.method(getCache(), 'get', async (key) => cache.get(key));
		t.mock.method(getCache(), 'set', async (key, value) => { cache.set(key, value); return true; });
		const opts = { userId: 'reader', limit: 5 };
		const docs = Array.from({ length: 512 }, (_, n) => ({
			_id: String(n).padStart(24, '0'), message_id: `mail-${n}`, createdAt: new Date(1000 - n), updatedAt: new Date(1000 - n),
			subject: 'x'.repeat(200), from: ['sender@example.org'], to: ['recipient@example.org'], labels: ['inbox'], mailbox: 'inbox',
		}));
		let hydrated = 0;
		let bytes = 0;
		let stale = false;
		Email.find = (query, projection) => {
			const fields = projection.split(' ');
			const selected = query._id ? docs.filter((doc) => query._id.$in.includes(doc._id)) : docs;
			const rows = selected.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])));
			bytes += Buffer.byteLength(JSON.stringify(rows));
			if (fields.includes('subject')) hydrated += rows.length;
			if (query._id) {
				if (stale) rows[0].references = ['new-bridge'];
				return { lean: async () => rows.reverse() };
			}
			return { limit() { return this; }, lean() { return this; }, cursor: () => ({ async *[Symbol.asyncIterator]() { yield* rows; } }) };
		};
		const first = await listEmailPage('host-1', undefined, opts);
		assert.equal(hydrated, 5);
		bytes = 0;
		const resume = { ...opts, cursor: first.next_cursor };
		const second = await listEmailPage('host-1', undefined, resume);
		assert.equal(hydrated, 10);
		assert.deepEqual(second.emails.map((row) => row._id), docs.slice(5, 10).map((row) => row._id));
		const fullBytes = Buffer.byteLength(JSON.stringify(docs));
		t.diagnostic(`512-row cursor with limit 5: ${bytes} projected JSON bytes vs ${fullBytes} with all display fields`);
		assert.ok(bytes < fullBytes / 2);
		stale = true;
		await assert.rejects(listEmailPage('host-1', undefined, resume), { code: 'invalid_email_cursor', status: 409 });
	});

	it('MCP email lists expose the next numeric page when the cache cannot retain a cursor', async (t) => {
		t.mock.method(getCache(), 'set', async () => false);
		t.mock.method(Tenant, 'findOne', () => ({ lean: async () => null }));
		Email.findOne = () => ({ sort() { return this; }, lean: async () => null });
		const docs = [
			{ _id: 'a', message_id: 'a', updatedAt: new Date(3000) },
			{ _id: 'b', message_id: 'b', updatedAt: new Date(2000) },
			{ _id: 'c', message_id: 'c', updatedAt: new Date(1000) },
		];
		Email.find = filter => {
			if (filter._id?.$in) return { lean: async () => docs.filter((row) => filter._id.$in.includes(row._id)) };
			if (filter._id) return { select() { return this; }, lean: async () => [] };
			if ('createdAt' in filter) {
				const rows = filter.updatedAt?.$ne === null ? [...docs] : [];
				return { sort() { return this; }, lean() { return this; }, cursor: () => ({ next: async () => rows.shift(), close: async () => {} }) };
			}
			return { limit() { return this; }, lean() { return this; }, cursor: () => ({ async *[Symbol.asyncIterator]() { yield* docs; } }) };
		};
		const { emails, next_cursor, has_more, next_page } = await listEmailPage('host-1', undefined, { userId: 'reader-1', limit: 2 });
		assert.deepEqual(emails.map(({ _id }) => _id), ['a', 'b']);
		assert.deepEqual({ next_cursor, has_more, next_page }, { next_cursor: null, has_more: true, next_page: 2 });
		assert.deepEqual((await listEmailPage('host-1', undefined, { userId: 'reader-1', page: next_page, limit: 2 })).emails.map(({ _id }) => _id), ['c']);
	});

	it('MCP email reads use Mongo code point windows and exclude the full body', async (t) => {
		const match = { _id: 'email-1', host_id: 'host-1', in_trash: { $ne: true } };
		Email.findOne = (query) => ({ cast() { assert.deepEqual(query, match); return query; } });
		const window = { text_content: '😀', total_chars: 3 };
		t.mock.method(Email, 'aggregate', async (pipeline) => {
			const projection = (field, offset, limit) => ({
				text_content: { $substrCP: [{ $ifNull: [field, ''] }, offset, limit] },
				total_chars: { $strLenCP: { $ifNull: [field, ''] } },
			});
			assert.deepEqual(pipeline, [
				{ $match: match },
				{ $project: { _id: 1, project: 1, subject: 1, mailbox: 1, labels: 1, from: 1, to: 1, cc: 1, bcc: 1, source: 1, in_trash: 1, createdAt: 1, updatedAt: 1, attachment_text: projection('$attachment_text_content', 0, 2), body_text: projection('$text_content', 1, 1) } },
			]);
			return [{ _id: 'email-1', body_text: window, attachment_text: window }];
		});
		const email = await getEmail('host-1', 'email-1', { mcp: true, bodyRange: { offset: 1, limit: 1 }, range: { offset: 0, limit: 2 } });
		assert.deepEqual(email, { _id: 'email-1', body_text: window, attachment_text: window });
	});

	it('MCP discovers a full thread on slim metadata and loads only the requested message page', async () => {
		const docs = Array.from({ length: 41 }, (_, index) => ({
			_id: `m-${String(index).padStart(2, '0')}`,
			message_id: `message-${index}`,
			in_reply_to: index ? `message-${index - 1}` : '',
			subject: 'Subject',
			updatedAt: new Date(Math.floor(index / 2) * 1000),
			text_content: 'Private body',
			attachment_text_content: 'Private attachment',
		}));
		const projectFields = (doc, projection) => Object.fromEntries(Object.entries(doc).filter(([field]) => field === '_id' || projection.split(' ').includes(field)));
		Email.findOne = (query, projection) => ({ lean: async () => {
			assert.equal(query.host_id, 'host-1');
			assert.deepEqual(query.in_trash, { $ne: true });
			assert.doesNotMatch(projection, /text_content|subject/);
			const doc = docs.find((candidate) => candidate._id === query._id);
			return doc ? projectFields(doc, projection) : null;
		} });
		Email.find = (query, projection) => {
			if (query._id.$in) {
				assert.doesNotMatch(projection, /text_content|references|in_reply_to/);
				assert.deepEqual(query._id.$in, ['m-08', 'm-07', 'm-06', 'm-05']);
				return { lean: async () => docs.filter((doc) => query._id.$in.includes(doc._id)).map((doc) => projectFields(doc, projection)) };
			}
			let linked;
			let selected;
			const lookup = { select(fields) {
				assert.doesNotMatch(fields, /text_content|subject/);
				selected = fields;
				linked = docs.filter((doc) => !query._id.$nin.includes(doc._id) && query.$or.some((clause) => Object.entries(clause).some(([field, criteria]) => criteria.$in.includes(doc[field]))));
				return lookup;
			}, lean: () => ({ cursor: () => ({ async *[Symbol.asyncIterator]() { yield* linked.map((doc) => projectFields(doc, selected)); } }) }) };
			return lookup;
		};
		const page = await getEmailThread('host-1', 'm-00', { mcp: true, page: 9, limit: 4, order: 'desc' });
		assert.deepEqual(page.emails.map((email) => email._id), ['m-08', 'm-07', 'm-06', 'm-05']);
		assert.ok(page.emails.every((email) => email.subject === 'Subject' && !('text_content' in email) && !('in_reply_to' in email)));
		assert.deepEqual({ page: page.page, limit: page.limit, total: page.total, has_more: page.has_more }, { page: 9, limit: 4, total: 41, has_more: true });
		assert.deepEqual(await getEmailThread('host-1', 'missing', { mcp: true }), { emails: [], page: 1, limit: 20, total: 0, has_more: false });
		await assert.rejects(getEmailThread('host-1', 'm-00', { mcp: true, limit: 51 }), { status: 400 });
	});

});

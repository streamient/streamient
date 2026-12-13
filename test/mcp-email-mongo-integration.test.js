import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { Tenant } from '../modules/tenancy.js';
import { Project } from '../model/project.js';
import { Email } from '../model/email.js';
import { GraphLink } from '../model/graph_link.js';
import { deleteEmail, getEmail, ingestEmail, listEmailPage, updateEmail } from '../services/email_ingest_service.js';
import { batchRestore, restoreItem } from '../services/trash_service.js';

test('MCP email continuation and body windows use scoped Mongo rows', { skip: process.env.STREAMIENT_MCP_EMAIL_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_mcp_email_test_${randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Email.init();
	const snapshots = new Map();
	t.mock.method(getCache(), 'get', async (key) => snapshots.get(key));
	t.mock.method(getCache(), 'set', async (key, value) => { snapshots.set(key, value); return true; });

	const project = new mongoose.Types.ObjectId();
	const otherProject = new mongoose.Types.ObjectId();
	const owner = new mongoose.Types.ObjectId();
	const host_id = 'scoped-email-list';
	const active = { project, owner, host_id, in_trash: false };
	const at = (time) => new Date(time * 1000);
	const { insertedIds } = await Email.collection.insertMany([
		{ ...active, message_id: 'latest', references: ['root'], createdAt: at(5), updatedAt: at(7), text_content: 'é🎉B', html_content: '<p>full body</p>', attachment_text_content: 'attach' },
		{ ...active, message_id: 'legacy', updatedAt: at(4) },
		{ ...active, message_id: 'older', references: ['root'], createdAt: at(1), updatedAt: at(2) },
		{ ...active, project: otherProject, message_id: 'other', references: ['legacy', 'root'], updatedAt: at(8) },
	]);

	const opts = { userId: String(owner), limit: 1 };
	const first = await listEmailPage(host_id, project, opts);
	assert.deepEqual(first.emails.map(({ _id, createdAt, updatedAt, text_content }) => [_id, createdAt, updatedAt, text_content]), [[insertedIds[0], at(5), at(7), undefined]]);
	assert.ok(first.next_cursor);
	const second = await listEmailPage(host_id, project, { ...opts, cursor: first.next_cursor });
	assert.deepEqual(second.emails.map(({ _id, createdAt, updatedAt }) => [_id, createdAt, updatedAt]), [[insertedIds[1], undefined, at(4)]]);
	assert.equal(second.has_more, false);

	const windowed = await getEmail(host_id, insertedIds[0], { mcp: true, bodyRange: { offset: 1, limit: 1 } });
	assert.deepEqual(windowed.body_text, { text_content: '🎉', total_chars: 3 });
	for (const field of ['text_content', 'html_content', 'attachment_text_content', 'references']) assert.equal(Object.hasOwn(windowed, field), false);

	await Email.collection.updateOne({ _id: insertedIds[2] }, { $set: { references: ['root', 'legacy'] } });
	await assert.rejects(listEmailPage(host_id, project, { ...opts, cursor: first.next_cursor }), { code: 'invalid_email_cursor', status: 409 });
});

test('concurrent raw deliveries deduplicate per tenant and preserve historical duplicates', { skip: process.env.STREAMIENT_MCP_EMAIL_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_email_dedup_test_${randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName, autoIndex: false });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const owner = new mongoose.Types.ObjectId();
	const host_id = 'dedup-test';
	const [a, b] = await Project.create(['A', 'B'].map((name) => ({ name, owner, host_id })));
	const historical = { owner, host_id, project: a._id, raw_hash: 'historical', mailbox: 'archived', message_id: '', subject: 'Preserved' };
	await Email.collection.insertMany([{ ...historical }, { ...historical }]);
	await Email.createIndexes();
	const ingest = (project, payload) => ingestEmail(owner, host_id, { project, ...payload }, { skipSideEffects: true });
	const saved = await ingest(a._id, { parsed_email: { raw_hash: 'historical', subject: 'Replacement' } });
	assert.equal(saved.mailbox, 'archived');
	assert.equal(await Email.countDocuments(historical), 2);

	const delivery = { raw_email: 'From: sender@example.com\r\nSubject: Broadcast\r\n\r\nBody' };
	const results = await Promise.allSettled([a, b, a, b].map(({ _id }) => ingest(_id, delivery)));
	const winners = results.filter(({ status }) => status === 'fulfilled').map(({ value }) => value);
	assert.ok(winners.length > 0);
	assert.equal(new Set(winners.map((email) => String(email._id))).size, 1);
	for (const { status, reason } of results) if (status === 'rejected') assert.equal(reason.code, 'email_already_exists');
	assert.equal(await Email.countDocuments({ host_id, raw_hash: winners[0].raw_hash }), 1);
	const retry = await ingest(winners[0].project, { ...delivery, mailbox: 'spam' });
	assert.equal(retry.mailbox, 'inbox');
	assert.deepEqual(retry.updatedAt, winners[0].updatedAt);
});

test('late and edited messages reconcile generated email links without taking over manual links', { skip: process.env.STREAMIENT_MCP_EMAIL_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = 'streamient_email_links_' + randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await GraphLink.createIndexes();
	const owner = new mongoose.Types.ObjectId();
	const host_id = 'thread-links';
	await Tenant.create({ host_id, name: 'Thread test', owner });
	const project = await Project.create({ name: 'Inbox', owner, host_id });
	const ctx = { skipSideEffects: true };
	const ingest = (message_id, headers = {}) => ingestEmail(owner, host_id, { project: project._id, parsed_email: { message_id, subject: message_id, ...headers } }, ctx);
	const first = await ingest('first', { references: ['parent'] });
	const second = await ingest('second', { in_reply_to: 'parent' });
	const trashed = await ingest('trashed', { references: ['parent'] });
	await updateEmail(host_id, trashed._id, { in_trash: true }, ctx);
	const parent = await ingest('parent');
	assert.equal(parent.link_warning, undefined);
	const generated = { host_id, source_id: parent._id, auto_thread: true };
	assert.equal(await GraphLink.countDocuments(generated), 2);
	await ingest('parent');
	assert.equal(await GraphLink.countDocuments(generated), 2);
	const manual = await ingest('manual');
	const edge = await GraphLink.create({ owner, host_id, source_id: manual._id, target_id: first._id, source_type: 'emails', target_type: 'emails', label: 'thread' });
	await updateEmail(host_id, first._id, { references: ['manual'] }, ctx);
	assert.equal(await GraphLink.countDocuments({ ...generated, target_id: first._id }), 0);
	assert.equal(await GraphLink.countDocuments({ ...generated, target_id: second._id }), 1);
	await updateEmail(host_id, first._id, { references: [] }, ctx);
	await updateEmail(host_id, parent._id, { message_id: 'renamed' }, ctx);
	assert.equal(await GraphLink.countDocuments({ host_id }), 1);
	assert.equal(await GraphLink.countDocuments({ _id: edge._id, auto_thread: { $exists: false } }), 1);
});

test('single and batch Trash restores rebuild email thread links after transactional cleanup', { skip: process.env.STREAMIENT_MCP_EMAIL_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = 'streamient_email_restore_' + randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	t.mock.method(getCache(), 'invalidateScope', async () => {});
	const adapter = config.socketIO.adapter;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.socketIO.adapter = adapter; });
	await GraphLink.createIndexes();
	const owner = new mongoose.Types.ObjectId();
	const host_id = 'restore-links';
	await Tenant.create({ host_id, name: 'Restore test', owner });
	const project = await Project.create({ name: 'Inbox', owner, host_id });
	const ingest = (message_id, headers = {}) => ingestEmail(owner, host_id, { project: project._id, parsed_email: { message_id, subject: message_id, ...headers } }, { skipSideEffects: true });
	const parent = await ingest('parent');
	const reply = await ingest('reply', { in_reply_to: 'parent', text: 'Keep this reply' });
	const last = await ingest('last', { references: ['reply'] });
	await Email.create({ owner, host_id: 'other-host', project: project._id, message_id: 'foreign', in_reply_to: 'reply' });
	const generated = { host_id, auto_thread: true, label: 'thread' };
	const deps = { bulkIndexDocuments: async () => [] };
	const trash = (doc) => deleteEmail(host_id, doc._id, { indexEmailFn: async () => {} });
	const assertThreadLinks = async () => {
		assert.equal(await GraphLink.countDocuments(generated), 2);
		assert.equal(await GraphLink.countDocuments({ ...generated, source_id: parent._id, target_id: reply._id }), 1);
		assert.equal(await GraphLink.countDocuments({ ...generated, source_id: reply._id, target_id: last._id }), 1);
	};
	await assertThreadLinks();
	let linksAtIndex;
	await deleteEmail(host_id, reply._id, { indexEmailFn: async () => { linksAtIndex = await GraphLink.countDocuments(generated); } });
	assert.equal(linksAtIndex, 0);
	const restored = await restoreItem(host_id, 'emails', reply._id, deps);
	assert.equal(restored.text_content, 'Keep this reply');
	await assertThreadLinks();

	await trash(parent);
	await trash(reply);
	assert.equal(await GraphLink.countDocuments(generated), 0);
	const batch = await batchRestore(host_id, [reply, parent].map(({ _id }) => ({ type: 'emails', id: String(_id) })), deps);
	assert.equal(batch.length, 2);
	await assertThreadLinks();

	await trash(reply);
	const failure = t.mock.method(GraphLink, 'bulkWrite', async () => { throw new Error('graph unavailable'); });
	const pending = await restoreItem(host_id, 'emails', reply._id, deps);
	assert.equal(failure.mock.callCount(), 2);
	assert.match(pending.link_warning, /thread links/);
	assert.equal(pending.in_trash, false);
	assert.equal(pending.text_content, 'Keep this reply');
});

test('large inbox seeks across tied dates, legacy timestamps and bridges with a bounded cursor', { skip: process.env.STREAMIENT_MCP_EMAIL_INTEGRATION !== '1', timeout: 60000 }, async (t) => {
	assert.ok(process.env.MONGO_URI);
	const dbName = 'streamient_mcp_seek_' + randomUUID().replaceAll('-', '');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Email.init();
	const cache = new Map();
	t.mock.method(getCache(), 'get', async (key) => cache.get(key));
	t.mock.method(getCache(), 'set', async (key, value) => {
		assert.ok(JSON.stringify(value).length < 1024);
		cache.set(key, JSON.parse(JSON.stringify(value)));
		return true;
	});
	const host_id = 'seek';
	const project = new mongoose.Types.ObjectId();
	const opts = { userId: 'agent', limit: 5 };
	const docs = Array.from({ length: 513 }, (_, i) => ({
		_id: new mongoose.Types.ObjectId(), host_id, project, in_trash: false, message_id: 'm' + i,
		...(i < 500 && { createdAt: new Date(100) }), ...(i < 507 && { updatedAt: new Date(100) }),
	}));
	await Email.collection.insertMany(docs);
	const ordered = [...docs.slice(0, 500).reverse(), ...docs.slice(500, 507).reverse(), ...docs.slice(507).reverse()];
	const cursor = mongoose.Query.prototype.cursor;
	let visits = 0;
	let probes = 0;
	t.mock.method(mongoose.Query.prototype, 'cursor', function (...args) {
		const stream = cursor.apply(this, args);
		if (this.options.limit) probes++;
		else {
			const next = stream.next.bind(stream);
			stream.next = async () => {
				const row = await next();
				if (row) visits++;
				return row;
			};
		}
		return stream;
	});
	const all = [];
	let token;
	let first;
	let pages = 0;
	do {
		const page = await listEmailPage(host_id, project, { ...opts, cursor: token });
		pages++;
		all.push(...page.emails.map((email) => String(email._id)));
		token = page.next_cursor;
		if (!first) first = token;
		assert.equal(Boolean(token), page.has_more);
	} while (token && pages < 105);
	assert.deepEqual(all, ordered.map((doc) => String(doc._id)));
	assert.equal(pages, 103);
	assert.equal(probes, 1);
	assert.ok(visits < 900);
	t.diagnostic('513 independent emails / 103 pages, date cursor rows ' + visits + ', plus one 513-row snapshot probe');
	const resume = { ...opts, cursor: first };
	await assert.rejects(listEmailPage(host_id, project, { ...resume, userId: 'other' }), { code: 'invalid_email_cursor' });
	await Email.collection.updateOne({ _id: ordered[5]._id }, { $set: { references: ['m499'] } });
	await assert.rejects(listEmailPage(host_id, project, resume), { code: 'invalid_email_cursor' });
	await Email.collection.updateOne({ _id: ordered.at(-1)._id }, { $set: { references: ['m499', 'm489'] } });
	const start = await listEmailPage(host_id, project, opts);
	const follow = await listEmailPage(host_id, project, { ...opts, cursor: start.next_cursor });
	assert.deepEqual(follow.emails.map((row) => String(row._id)), [6, 7, 8, 9, 11].map((i) => String(ordered[i]._id)));
	await Email.collection.updateOne({ _id: ordered[100]._id }, { $set: { updatedAt: new Date(200) } });
	await assert.rejects(listEmailPage(host_id, project, { ...opts, cursor: start.next_cursor }), { code: 'invalid_email_cursor' });

	// Both indexed date maxima remain unchanged when an older thread edit
	// commits behind a future-dated row. The transactional revision must win.
	const owner = new mongoose.Types.ObjectId();
	await Tenant.create({ host_id, name: 'Seek test', owner });
	await Project.create({ _id: project, host_id, name: 'Inbox', owner });
	await Email.collection.updateOne({ _id: ordered[100]._id }, { $set: { updatedAt: new Date(Date.now() + 60000) } });
	const beforeEdit = await listEmailPage(host_id, project, opts);
	await updateEmail(host_id, ordered[1]._id, { references: ['m490'] }, { skipSideEffects: true });
	await assert.rejects(listEmailPage(host_id, project, { ...opts, cursor: beforeEdit.next_cursor }), { code: 'invalid_email_cursor' });
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { Email } from '../model/email.js';
import { Project } from '../model/project.js';
import { getEmail, getEmailThread, ingestForwardedEmail, listEmails } from '../services/email_ingest_service.js';
import { migrateEmailMessageIdIndex } from '../scripts/migrate-email-message-id-index.mjs';
import { getCache } from '../modules/cache.js';

test('isolated Mongo email migration preserves rows and allows independent account copies', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName: `streamient_email_audit_${crypto.randomUUID().replaceAll('-', '')}`, autoIndex: false });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Email.createCollection();
	await Email.collection.createIndex({ message_id: 1 }, { name: 'message_id_1', unique: true, partialFilterExpression: { message_id: { $gt: '' } } });
	const owner = new mongoose.Types.ObjectId();
	const projects = await Project.create([{ name: 'A', host_id: 'host-a', owner }, { name: 'B', host_id: 'host-b', owner }]);
	const message = { messageId: '<same-broadcast@example.invalid>', from: 'sender@example.invalid', to: 'reader@example.invalid', subject: 'Broadcast', text: 'Independent account content' };
	const first = await ingestForwardedEmail(owner, 'host-a', { ...message, project: projects[0]._id }, { skipSideEffects: true });
	assert.ok(first._id);
	assert.deepEqual((await migrateEmailMessageIdIndex()).drop, ['message_id_1']);
	await migrateEmailMessageIdIndex({ apply: true });
	const indexes = await Email.collection.listIndexes().toArray();
	assert.ok(indexes.some((entry) => entry.name === 'host_message_id_unique' && entry.unique));
	assert.ok(!indexes.some((entry) => entry.name === 'message_id_1'));
	const second = await ingestForwardedEmail(owner, 'host-b', { ...message, project: projects[1]._id }, { skipSideEffects: true });
	assert.notEqual(String(first._id), String(second._id));
	const repeated = await Promise.all(Array.from({ length: 8 }, () => ingestForwardedEmail(owner, 'host-a', { ...message, project: projects[0]._id }, { skipSideEffects: true })));
	assert.ok(repeated.every((value) => String(value._id) === String(first._id)));
	assert.equal(await Email.countDocuments(), 2);
});

test('isolated Mongo email pages respect tenant, project, trash, transitive threads, and legacy timestamps', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName: `streamient_email_list_${crypto.randomUUID().replaceAll('-', '')}`, autoIndex: false });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const project = new mongoose.Types.ObjectId();
	const owner = new mongoose.Types.ObjectId();
	const base = { host_id: 'host-a', project, owner, in_trash: false, text_content: 'body', attachment_text_content: 'a🎉b' };
	const message = (message_id, age, fields = {}) => ({ ...base, message_id, createdAt: new Date(age * 1000), updatedAt: new Date(age * 1000), ...fields });
	const { insertedIds } = await Email.collection.insertMany([
		message('newest', 12, { references: ['missing-a'] }),
		message('sibling', 11, { references: ['missing-b'] }),
		message('unrelated', 10),
		message('other-tenant', 15, { host_id: 'host-b' }),
		message('other-project', 14, { project: new mongoose.Types.ObjectId(), in_reply_to: 'unrelated' }),
		message('trashed', 13, { in_trash: true }),
		message('older-bridge', 5, { references: ['missing-b', 'missing-a'] }),
		{ ...base, message_id: 'legacy', updatedAt: new Date(9000) },
	]);
	await Email.createIndexes();
	const indexedSort = { createdAt: -1, updatedAt: -1, _id: -1 };
	const dateCases = [{ createdAt: { $ne: null } }, { createdAt: null, updatedAt: { $ne: null } }, { createdAt: null, updatedAt: null }];
	for (const projectScope of [{}, { project }]) {
		for (const dateCase of dateCases) {
			const index = { host_id: 1, in_trash: 1, ...(projectScope.project ? { project: 1 } : {}), ...indexedSort };
			const plan = await Email.find({ host_id: 'host-a', in_trash: false, ...projectScope, ...dateCase }).sort(indexedSort).hint(index).explain();
			assert.doesNotMatch(JSON.stringify(plan.queryPlanner.winningPlan), /"stage":"SORT"/);
		}
	}
	const page = await listEmails('host-a', project.toString(), { mcp: true, limit: 2 });
	assert.deepEqual(page.map((email) => String(email._id)), [String(insertedIds[0]), String(insertedIds[2])]);
	assert.ok(page.every((email) => email.thread_latest_id === email._id && !Object.hasOwn(email, 'text_content') && !Object.hasOwn(email, 'attachment_text_content')));
	const second = await listEmails('host-a', project.toString(), { mcp: true, limit: 2, page: 2 });
	assert.deepEqual(second.map((email) => String(email._id)), [String(insertedIds[7])]);
	const options = { mcp: true, range: { offset: 1, limit: 1 } };
	const bounded = await getEmail('host-a', String(insertedIds[0]), options);
	assert.deepEqual(bounded.attachment_text, { text_content: '🎉', total_chars: 3 });
	assert.equal(bounded.text_content, 'body');
	assert.equal(bounded.attachment_text_content, undefined);
	assert.deepEqual(await getEmail('host-a', insertedIds[0], { ...options, attachmentOnly: true }), { _id: insertedIds[0], project, attachment_text: { text_content: '🎉', total_chars: 3 } });
	assert.equal(await getEmail('host-a', insertedIds[3], options), undefined);
	assert.equal(await getEmail('host-a', insertedIds[5], options), undefined);
	assert.equal((await getEmail('host-a', insertedIds[0])).attachment_text_content, 'a🎉b');
	const thread = await getEmailThread('host-a', insertedIds[0]);
	assert.deepEqual(thread.map((doc) => doc.message_id), ['older-bridge', 'sibling', 'newest']);
	const threadPage = await getEmailThread('host-a', insertedIds[0], { mcp: true, page: 2, limit: 1 });
	assert.deepEqual(threadPage.emails.map((doc) => String(doc._id)), [String(insertedIds[1])]);
	assert.ok(threadPage.emails.every((doc) => !Object.hasOwn(doc, 'text_content') && !Object.hasOwn(doc, 'references')));
	assert.equal(threadPage.total, 3);
	assert.equal(threadPage.has_more, true);
});

test('isolated Mongo thread snapshots reuse ordered IDs and reject changed membership and sort keys', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 30000 }, async (t) => {
	await mongoose.connect(config.mongoUri, { ...config.mongoOptions, dbName: `streamient_email_thread_${crypto.randomUUID().replaceAll('-', '')}`, autoIndex: false });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	const cached = new Map();
	const cache = getCache();
	t.mock.method(cache, 'get', async (key) => cached.get(key));
	t.mock.method(cache, 'set', async (key, value) => cached.set(key, structuredClone(value)));
	const find = Email.find;
	let traversals = 0;
	t.mock.method(Email, 'find', function (filter, ...args) {
		if (filter.$or) traversals++;
		return find.call(this, filter, ...args);
	});

	const base = { host_id: 'host-a', project: new mongoose.Types.ObjectId(), owner: new mongoose.Types.ObjectId(), in_trash: false, text_content: 'Private', subject: 'Old metadata' };
	const message = (message_id, references, time, fields = {}) => ({ ...base, message_id, references, createdAt: new Date(time), updatedAt: new Date(time), ...fields });
	const { insertedIds: { 0: root, 1: bridge, 2: sibling, 3: replacement } } = await Email.collection.insertMany([
		message('root', ['a'], 100),
		message('bridge', ['a', 'b'], 200),
		message('sibling', ['b'], 300),
		message('replacement', ['a'], 400, { in_trash: true }),
		message('foreign', ['a'], 500, { host_id: 'host-b' }),
	]);
	const read = (page = 1, order = 'asc', host = 'host-a') => getEmailThread(host, root, { mcp: true, reuseSnapshot: true, page, order, limit: 1 });
	const first = await read();
	assert.deepEqual(first.emails.map(({ _id }) => _id), [root]);
	assert.equal(first.total, 3);
	assert.equal(cached.size, 1);
	const previousTraversals = traversals;

	await Email.collection.updateOne({ _id: bridge }, { $set: { subject: 'Fresh metadata' } });
	const second = await read(2);
	assert.deepEqual(second.emails.map(({ _id }) => _id), [bridge]);
	assert.equal(second.emails[0].subject, 'Fresh metadata');
	assert.equal(second.emails[0].text_content, undefined);
	assert.deepEqual((await read(1, 'desc')).emails.map(({ _id }) => _id), [sibling]);
	assert.equal((await read(1, 'asc', 'host-b')).total, 0);
	assert.equal(traversals, previousTraversals);

	await Email.collection.updateOne({ _id: bridge }, { $set: { references: ['a'] } });
	await Email.collection.updateOne({ _id: replacement }, { $set: { in_trash: false } });
	const swapped = await read(3);
	assert.deepEqual(swapped.emails.map(({ _id }) => _id), [replacement]);
	assert.equal(swapped.total, 3);
	assert.ok(traversals > previousTraversals);

	await Email.collection.updateOne({ _id: replacement }, { $set: { createdAt: new Date(50) } });
	assert.deepEqual((await read()).emails.map(({ _id }) => _id), [replacement]);
	await Email.collection.deleteOne({ _id: bridge });
	assert.equal((await read()).total, 2);
	await Email.collection.updateOne({ _id: root }, { $set: { in_trash: true } });
	assert.deepEqual(await read(), { emails: [], page: 1, limit: 1, total: 0, has_more: false });
});

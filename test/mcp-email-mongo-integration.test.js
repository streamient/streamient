import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { Project } from '../model/project.js';
import { Email } from '../model/email.js';
import { getEmail, ingestEmail, listEmailPage } from '../services/email_ingest_service.js';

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

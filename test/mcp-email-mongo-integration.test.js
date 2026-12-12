import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { getCache } from '../modules/cache.js';
import { Email } from '../model/email.js';
import { getEmail, listEmailPage } from '../services/email_ingest_service.js';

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
	for (const field of ['text_content', 'html_content', 'attachment_text_content']) assert.equal(Object.hasOwn(windowed, field), false);

	await Email.collection.updateOne({ _id: insertedIds[2] }, { $set: { references: ['root', 'legacy'] } });
	await assert.rejects(listEmailPage(host_id, project, { ...opts, cursor: first.next_cursor }), { code: 'invalid_email_cursor', status: 409 });
});

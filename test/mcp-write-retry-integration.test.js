import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import router from '../routes/api.js';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { AuditLog } from '../model/audit_log.js';
import { McpWriteReceipt } from '../model/mcp_write_receipt.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { getCache } from '../modules/cache.js';
import { accountWork } from '../modules/tenancy.js';
import { getMemory, storeMemory, suggestMemoryTags } from '../services/memory_service.js';
import { createNote, getNote } from '../services/note_service.js';

test('MCP create retries are atomic, scoped and safe after trash or purge', { skip: process.env.STREAMIENT_FENCE_INTEGRATION !== '1', timeout: 60000 }, async (t) => {
	assert.ok(process.env.MONGO_URI, 'MONGO_URI is required for fence integration');
	const dbName = `streamient_mcp_write_test_${randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([Project.init(), Note.init(), Memory.init(), McpWriteReceipt.init()]);
	const { adapter } = config.socketIO;
	const { enabled } = config.obsidian;
	config.socketIO.adapter = 'memory';
	config.obsidian.enabled = false;
	t.after(() => { config.socketIO.adapter = adapter; config.obsidian.enabled = enabled; });
	t.mock.method(getCache(), 'invalidateScope', async () => {});
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const audit = t.mock.method(AuditLog, 'create', async () => ({}));
	const host = 'mcp-write-retry';
	const otherHost = 'mcp-write-other-host';
	const owner = new mongoose.Types.ObjectId();
	const otherOwner = new mongoose.Types.ObjectId();
	const [project, otherProject, otherTenantProject] = await Project.create([
		{ name: 'Default', host_id: host, owner, is_default: true },
		{ name: 'Another project', host_id: host, owner },
		{ name: 'Other tenant', host_id: otherHost, owner, is_default: true },
	]);
	const ctx = { channel: 'mcp', compact: true, idempotency_key: 'shared-operation' };
	const data = { title: 'One write', content: 'A😀BC', tags: [' core ', 'core'], project: project._id };
	for (const [Model, write, read] of [[Note, createNote, getNote], [Memory, storeMemory, getMemory]]) {
		const startAudit = audit.mock.callCount();
		const concurrent = await Promise.all(Array.from({ length: 5 }, () => write(owner, host, data, ctx)));
		const [item] = concurrent;
		assert.ok(concurrent.every((result) => String(result._id) === String(item._id)));
		assert.equal(concurrent.filter((result) => result.duplicate === true).length, 4);
		assert.equal(audit.mock.callCount(), startAudit + 1);
		assert.equal(await Model.countDocuments({ host_id: host, title: data.title }), 1);
		assert.deepEqual(item.tags, ['core']);
		const window = await read(host, item._id, { mcp: true, range: { offset: 1, limit: 2 } });
		assert.equal(window.text_content, '😀B');
		assert.equal(window.total_chars, 4);
		assert.equal(window.content, undefined);
		const retry = await write(owner, host, { ...data, project: undefined, tags: ['core'] }, { ...ctx, idempotency_key: ' shared-operation ' });
		assert.equal(String(retry._id), String(item._id));
		assert.equal(retry.duplicate, true);
		assert.equal(retry.fingerprint, undefined);
		assert.equal(retry.idempotency_key, undefined);
		await assert.rejects(write(owner, host, { ...data, title: 'Changed payload' }, ctx), { status: 409, code: 'idempotency_conflict' });
		await assert.rejects(write(owner, host, { ...data, project: otherProject._id }, ctx), { status: 409, code: 'idempotency_conflict' });
		const sameKeyOtherOwner = await write(otherOwner, host, data, ctx);
		const sameKeyOtherHost = await write(owner, otherHost, { ...data, project: otherTenantProject._id }, ctx);
		assert.notEqual(String(sameKeyOtherOwner._id), String(item._id));
		assert.notEqual(String(sameKeyOtherHost._id), String(item._id));
		await Model.updateOne({ _id: item._id }, { $set: { in_trash: true } });
		await assert.rejects(write(owner, host, data, ctx), { status: 409, code: 'idempotency_record_unavailable' });
		await Model.deleteOne({ _id: item._id });
		await assert.rejects(write(owner, host, data, ctx), { status: 409, code: 'idempotency_record_unavailable' });
	}

	const legacy = await Note.create({ owner, host_id: host, project: project._id, content: '<p>A😀BC</p>', title: 'Legacy' });
	const handler = router.stack.find(({ route }) => route?.path === '/notes/:id' && route.methods.get).route.stack.at(-1).handle;
	let response;
	await handler({ host_id: host, params: { id: legacy._id }, query: { mcp: 'true', offset: '1', limit: '2' } }, { json(data) { response = data.note; } });
	assert.equal(response.text_content, '😀B');
	assert.equal(response.total_chars, 4);
	assert.equal(response.next_offset, 3);
	assert.equal(response.legacy_html, undefined);

	const raceCtx = { ...ctx, idempotency_key: 'cross-project-race' };
	const race = await Promise.allSettled([project, otherProject].map(({ _id }) => createNote(owner, host, { ...data, title: 'Cross-project race', project: _id }, raceCtx)));
	assert.equal(race.filter(({ status }) => status === 'fulfilled').length, 1);
	assert.equal(race.find(({ status }) => status === 'rejected').reason.code, 'idempotency_conflict');
	assert.equal(await Note.countDocuments({ host_id: host, title: 'Cross-project race' }), 1);
	assert.equal(await McpWriteReceipt.countDocuments(), 7);

	await Memory.create([
		{ ...data, host_id: host, owner, title: 'Another core tag', tags: ['core'] },
		{ ...data, host_id: host, owner, title: 'Historical duplicate tags', tags: Array(5).fill('duplicate') },
	]);
	assert.deepEqual(await suggestMemoryTags(host, { projectId: project._id }), ['core', 'duplicate']);
});

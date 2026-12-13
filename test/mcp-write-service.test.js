import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import config from '../config.js';
import { AuditLog } from '../model/audit_log.js';
import { McpWriteReceipt } from '../model/mcp_write_receipt.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { Url } from '../model/url.js';
import { getCache } from '../modules/cache.js';
import { mcpIdempotencyKey, normalizeMcpWriteTags } from '../services/mcp_write_service.js';
import { getMemory, storeMemory, updateMemory } from '../services/memory_service.js';
import { createNote, getNote, updateNote } from '../services/note_service.js';
import { saveUrl, updateUrl } from '../services/url_service.js';
import { mockActiveProject } from './helpers/active-project.js';
import { mockTenantWork } from './helpers/tenant-work.js';

const ctx = { channel: 'mcp', compact: true };

test('normalizes MCP tags before counting and validates all write entry points', async () => {
	const distinct = Array.from({ length: 30 }, (_, i) => `tag-${i}`);
	assert.deepEqual(normalizeMcpWriteTags([...distinct, ' tag-1 ', 'tag-2'], ctx), distinct);
	assert.deepEqual(normalizeMcpWriteTags([' beta ', 'alpha', 'beta'], ctx), ['beta', 'alpha']);
	assert.throws(() => normalizeMcpWriteTags([...distinct, 'tag-30'], ctx), { code: 'invalid_tags' });
	assert.throws(() => normalizeMcpWriteTags(['x'.repeat(201)], ctx), { code: 'invalid_tags' });
	assert.throws(() => normalizeMcpWriteTags([null], ctx), { code: 'invalid_tags' });
	assert.deepEqual(normalizeMcpWriteTags([' beta ', '', 'beta'], { channel: 'web' }), [' beta ', '', 'beta']);
	for (const write of [createNote, storeMemory, saveUrl, updateNote, updateMemory, updateUrl]) {
		await assert.rejects(write('host', 'record', { tags: [' '] }, ctx), { status: 400, code: 'invalid_tags' });
	}
});

test('only MCP accepts an optional printable idempotency key', () => {
	assert.equal(mcpIdempotencyKey(ctx), undefined);
	assert.equal(mcpIdempotencyKey({ ...ctx, idempotency_key: '  operation-1  ' }), 'operation-1');
	assert.equal(mcpIdempotencyKey({ channel: 'web', idempotency_key: 'operation-1' }), undefined);
	for (const idempotency_key of [null, '', '  ', 'a\nb', 'x'.repeat(129)]) {
		assert.throws(() => mcpIdempotencyKey({ ...ctx, idempotency_key }), { status: 400, code: 'invalid_idempotency_key' });
	}
});

test('a matching note receipt skips a second create, audit, and graph invalidation', async (t) => {
	t.after(mockTenantWork());
	t.after(mockActiveProject());
	const { enabled } = config.obsidian;
	const { adapter } = config.socketIO;
	config.obsidian.enabled = false;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.obsidian.enabled = enabled; config.socketIO.adapter = adapter; });
	const audit = t.mock.method(AuditLog, 'create', async () => ({}));
	const invalidate = t.mock.method(getCache(), 'invalidateScope', async () => {});
	let receipt;
	let saved;
	t.mock.method(McpWriteReceipt, 'findById', (id) => ({ session() { return this; }, read() { return this; }, lean: async () => receipt?._id === id ? receipt : null }));
	t.mock.method(McpWriteReceipt, 'create', async ([payload]) => { receipt = payload; });
	const create = t.mock.method(Note, 'create', async ([payload]) => {
		saved = { _id: 'record', ...payload };
		return [saved];
	});
	t.mock.method(Note, 'findOne', (filter) => ({ session() { return this; }, read() { return this; }, lean: async () => saved?._id === filter._id && !saved.in_trash ? saved : null }));
	const write = (data) => createNote('user', 'host', { title: 'Original', ...data }, { ...ctx, idempotency_key: 'operation-1' });
	const original = await write();
	const replay = await write();
	assert.equal(original._id, replay._id);
	assert.equal(replay.duplicate, true);
	assert.match(receipt._id, /^[a-f0-9]{64}$/);
	assert.equal(create.mock.callCount(), 1);
	assert.equal(audit.mock.callCount(), 1);
	assert.equal(invalidate.mock.callCount(), 1);
	await assert.rejects(write({ title: 'Changed' }), { code: 'idempotency_conflict' });
	saved.in_trash = true;
	await assert.rejects(write(), { code: 'idempotency_record_unavailable' });
});

test('saved compact creates preserve Obsidian warnings and normalized tags', async (t) => {
	t.after(mockTenantWork());
	t.after(mockActiveProject());
	const { enabled } = config.obsidian;
	const { adapter } = config.socketIO;
	config.obsidian.enabled = true;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.obsidian.enabled = enabled; config.socketIO.adapter = adapter; });
	t.mock.method(getCache(), 'invalidateScope', async () => {});
	t.mock.method(AuditLog, 'create', async () => ({}));
	const vault = t.mock.method(ObsidianConnection, 'findOne', () => ({ lean: async () => { throw new Error('vault unavailable'); } }));
	t.mock.method(axios, 'get', async () => ({ data: '<title>Saved URL</title><main>Text</main>' }));
	t.mock.method(Url, 'findOne', async () => null);
	for (const [Model, write] of [[Note, createNote], [Memory, storeMemory], [Url, saveUrl]]) {
		let stored;
		t.mock.method(Model, 'create', async ([payload]) => {
			stored = { _id: 'record', ...payload, updatedAt: new Date() };
			return [stored];
		});
		t.mock.method(Model, 'findOneAndUpdate', () => ({ session() { return this; }, read() { return this; }, select(field) { assert.equal(field, '+obsidian_source.export_pending'); return this; }, lean: async () => stored }));
		const result = await write('user', 'host', { title: 'Saved', content: 'Text', tags: ['tag', ' tag '], url: 'https://example.com' }, ctx);
		assert.equal(result.html, undefined);
		assert.deepEqual(result.tags, ['tag']);
		assert.match(result.sync_warning, /saved.*Obsidian sync is pending/);
	}
	assert.equal(vault.mock.callCount(), 3);
});

test('note and memory text windows use database projections without selecting the full body', async (t) => {
	for (const [Model, read, field] of [[Note, getNote, '$text_content'], [Memory, getMemory, '$content']]) {
		let projection;
		const find = t.mock.method(Model, 'findOne', () => ({ select(value) { projection = value; return this; }, lean: async () => ({ text_content: '😀', total_chars: 9 }) }));
		const result = await read('host', 'record', { mcp: true, range: { offset: 5, limit: 1 } });
		assert.deepEqual(find.mock.calls[0].arguments[0], { host_id: 'host', _id: 'record', in_trash: { $ne: true } });
		assert.deepEqual(projection.text_content, { $substrCP: [{ $ifNull: [field, ''] }, 5, 1] });
		assert.deepEqual(projection.total_chars, { $strLenCP: { $ifNull: [field, ''] } });
		assert.equal(projection.content, undefined);
		assert.equal(projection.obsidian_source, undefined);
		assert.equal(projection['obsidian_source.file_id'], 1);
		assert.equal(projection['obsidian_source.connection_id'], 1);
		assert.equal(projection.updatedAt, 1);
		assert.equal(result.text_content, '😀');
	}
});

import { beforeEach, describe, it } from 'node:test';
import { mockTrashCleanup } from './helpers/trash-cleanup.js';
import assert from 'node:assert/strict';

import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { Project } from '../model/project.js';
import { batchPermanentDelete, batchRestore, emptyTrash, getTrashCount, listTrash, permanentDelete, restoreItem } from '../services/trash_service.js';
import { mockTenantWork } from './helpers/tenant-work.js';

const version = { trashed_at: '2026-01-01T00:00:00.001Z', updatedAt: '2026-01-01T00:00:00.002Z' };
const sourceId = '507f1f77bcf86cd799439011';

beforeEach((t) => { t.pending = mockTrashCleanup(t); });

function cloneDoc(doc) {
	return { ...doc };
}

function chainFindIds(ids) {
	const query = {
		select: () => query,
		limit: () => query,
		read: () => query,
		lean: async () => ids.map((id) => ({ _id: { toString: () => id } })),
	};
	return query;
}

describe('Trash service Typesense bulk writes', () => {
	it('lists mixed trash items from Typesense sorted by trashed date', async () => {
		const calls = [];
		const responses = {
			notes: {
				found: 1,
				hits: [
					{ document: { id: 'note-1', source_id: 'note-1', title: 'Note title', project_id: 'project-1', trashed_at: 1780662300 } },
				],
			},
			memory: {
				found: 0,
				hits: [],
			},
			urls: {
				found: 1,
				hits: [
					{ document: { id: 'url-1', source_id: 'url-1', title: 'URL title', url: 'https://example.com', project_id: 'project-1', trashed_at: 1780662200 } },
				],
			},
			emails: {
				found: 1,
				hits: [
					{ document: { id: 'email-1', source_id: 'email-1', subject: 'Email subject', project_id: 'project-1', trashed_at: 1780662400 } },
				],
			},
		};

		const result = await listTrash('host-1', { page: 1, limit: 2 }, {
			listTrashDocuments: async (hostId, types, options) => {
				calls.push({ hostId, types, options });
				return {
					found: 3,
					hits: [responses.emails.hits[0], responses.notes.hits[0]],
				};
			},
		});

		assert.deepEqual(result.items.map((item) => item._id), ['email-1', 'note-1']);
		assert.equal(result.items[0]._type, 'emails');
		assert.equal(result.items[0].subject, 'Email subject');
		assert.equal(result.total, 3);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].types, ['notes', 'memory', 'urls', 'emails']);
		assert.equal(calls[0].options.sort_by, 'trashed_at:desc');
		assert.equal(calls[0].options.union, true);
		assert.equal(calls[0].options.page, 1);
		assert.equal(calls[0].options.perPage, 2);
	});

	it('gets trash count from Typesense', async () => {
		const counts = { notes: 2, memory: 3, urls: 4, emails: 5 };
		const calls = [];

		const count = await getTrashCount('host-1', {
			listTrashDocuments: async (hostId, types, options) => {
				calls.push({ hostId, types, options });
				return Object.fromEntries(types.map((type) => [type, { found: counts[type], hits: [] }]));
			},
		});

		assert.equal(count, 14);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].types, ['notes', 'memory', 'urls', 'emails']);
		assert.equal(calls[0].options.perPage, 1);
	});

	it('restores selected items with one bulk index call per type', async () => {
		const restoreTenant = mockTenantWork();
		const originals = {
			noteFindOneAndUpdate: Note.findOneAndUpdate,
			noteUpdateMany: Note.updateMany,
			memoryFindOneAndUpdate: Memory.findOneAndUpdate,
			memoryUpdateMany: Memory.updateMany,
			projectFindOneAndUpdate: Project.findOneAndUpdate,
			projectUpdateOne: Project.updateOne,
		};
		const notes = new Map([
			['note-1', { _id: 'note-1', host_id: 'host-1', project: 'project-1', title: 'Note 1', in_trash: true }],
			['note-2', { _id: 'note-2', host_id: 'host-1', project: 'project-1', title: 'Note 2', in_trash: true }],
		]);
		const memories = new Map([
			['memory-1', { _id: 'memory-1', host_id: 'host-1', project: 'project-1', title: 'Memory 1', in_trash: true }],
		]);
		const indexCalls = [];
		const stateUpdates = [];

		Note.findOneAndUpdate = async (query, update) => {
			const doc = notes.get(query._id);
			if (!doc || doc.host_id !== query.host_id || doc.in_trash !== true) return null;
			Object.assign(doc, update.$set || {});
			delete doc.trashed_at;
			return cloneDoc(doc);
		};
		Memory.findOneAndUpdate = async (query, update) => {
			const doc = memories.get(query._id);
			if (!doc || doc.host_id !== query.host_id || doc.in_trash !== true) return null;
			Object.assign(doc, update.$set || {});
			delete doc.trashed_at;
			return cloneDoc(doc);
		};
		Note.updateMany = async (query, update, options) => stateUpdates.push({ type: 'notes', query, update, options });
		Memory.updateMany = async (query, update, options) => stateUpdates.push({ type: 'memory', query, update, options });
		Project.findOneAndUpdate = () => ({ select() { return this; }, lean: async () => ({ _id: 'project-1', host_id: 'host-1' }) });
		Project.updateOne = async () => ({ matchedCount: 1, modifiedCount: 1 });

		try {
			const restored = await batchRestore('host-1', [
				{ type: 'notes', id: 'note-1' },
				{ type: 'notes', id: 'note-2' },
				{ type: 'memories', id: 'memory-1' },
			], {
				bulkIndexDocuments: async (hostId, type, docs) => {
					indexCalls.push({ hostId, type, ids: docs.map((doc) => doc._id) });
					return docs.map((doc) => ({ id: doc._id, success: true }));
				},
			});

			assert.deepEqual(restored.map((doc) => doc._id), ['note-1', 'note-2', 'memory-1']);
			assert.deepEqual(indexCalls, [
				{ hostId: 'host-1', type: 'notes', ids: ['note-1', 'note-2'] },
				{ hostId: 'host-1', type: 'memory', ids: ['memory-1'] },
			]);
			assert.deepEqual(stateUpdates.map((call) => call.query), [
				{ _id: { $in: ['note-1', 'note-2'] }, host_id: 'host-1' },
				{ _id: { $in: ['memory-1'] }, host_id: 'host-1' },
			]);
			// bulkIndexDocuments now marks indexed via the claim protocol; only the
			// pending pre-step remains here, so there is no unconditional mark=true.
			assert.deepEqual(stateUpdates.map((call) => call.update.$set.is_indexed), [false, false]);
		} finally {
			Note.findOneAndUpdate = originals.noteFindOneAndUpdate;
			Note.updateMany = originals.noteUpdateMany;
			Memory.findOneAndUpdate = originals.memoryFindOneAndUpdate;
			Memory.updateMany = originals.memoryUpdateMany;
			Project.findOneAndUpdate = originals.projectFindOneAndUpdate;
			Project.updateOne = originals.projectUpdateOne;
			restoreTenant();
		}
	});

	it('empty trash uses returned deletes and preserves a restored item', async (t) => {
		const activeId = '507f1f77bcf86cd799439011';
		const removeCalls = [];
		const graphCalls = [];
		const indexCalls = [];
		const stateUpdates = [];
		for (const [Model, ids] of [[Note, ['note-1', 'note-2']], [Memory, ['memory-1']], [Url, []], [Email, ['email-1']]]) {
			t.mock.method(Model, 'findOneAndDelete', async () => ids.length ? { _id: ids.shift(), host_id: 'host-1' } : null);
			t.mock.method(Model, 'find', (filter) => filter.in_trash ? chainFindIds(ids) : ({ lean: async () => Model === Note ? filter._id.$in.filter((id) => id === activeId).map((id) => ({ _id: id })) : [] }));
		}
		t.mock.method(Note, 'updateMany', async (query, update) => stateUpdates.push({ query, update }));
		const result = await emptyTrash('host-1', {
			exportTrashDocuments: async (hostId, type) => type === 'notes' ? [{ source_id: 'note-1' }, { source_id: 'note-orphan' }, { source_id: activeId }] : [],
			bulkRemoveDocuments: async (hostId, type, ids) => removeCalls.push([type, ids]),
			removeGraphLinks: async (hostId, ids) => graphCalls.push(ids),
			bulkIndexDocuments: async (hostId, type, docs) => { indexCalls.push(...docs.map((doc) => String(doc._id))); return docs.map((doc) => ({ id: String(doc._id), success: true })); },
		});
		assert.deepEqual(result, { deleted: 5 });
		assert.equal(t.pending.size, 0);
		assert.deepEqual(removeCalls, [['notes', ['note-1', 'note-orphan', 'note-2']], ['memory', ['memory-1']], ['emails', ['email-1']]]);
		assert.deepEqual(graphCalls[0], ['note-1', 'note-orphan', 'note-2']);
		assert.deepEqual(indexCalls, [activeId]);
		// bulkIndexDocuments marks indexed via the claim protocol; only the
		// pending pre-step remains here.
		assert.deepEqual(stateUpdates.map((call) => call.update.$set.is_indexed), [false]);
	});

	it('snapshots every type before deleting and preserves concurrent restores, re-trash and new trash', async (t) => {
		const ids = Array.from({ length: 4 }, (_, i) => '507f1f77bcf86cd79943901' + i);
		const trashed_at = new Date(1);
		const snapshots = [];
		const removed = [];
		const repaired = [];
		const actions = [];
		const live = new Map([[ids[1], { _id: ids[1], in_trash: false }], [ids[2], { _id: ids[2], in_trash: true, trashed_at: new Date(2) }], [ids[3], { _id: ids[3], in_trash: true, trashed_at: new Date() }]]);
		for (const Model of [Note, Memory, Url, Email]) {
			t.mock.method(Model, 'find', (filter) => {
				if (!filter.in_trash) return { lean: async () => filter._id.$in.map((id) => live.get(id)).filter(Boolean) };
				assert.equal(filter.host_id, 'host-1');
				assert.ok(filter.$or[0].trashed_at.$lt instanceof Date);
				return { select() { return this; }, lean: async () => {
					snapshots.push(Model.modelName);
					if (Model === Note) return [{ _id: ids[0], trashed_at }];
					if (Model === Email) return ids.slice(1, 3).map((_id) => ({ _id, trashed_at }));
					return [];
				} };
			});
			t.mock.method(Model, 'findOneAndDelete', async (filter) => {
				assert.equal(snapshots.length, 4);
				actions.push(filter);
				return filter._id === ids[0] ? { _id: ids[0], host_id: 'host-1' } : null;
			});
		}
		t.mock.method(Email, 'updateMany', async () => {});
		const outcome = await emptyTrash('host-1', {
			exportTrashDocuments: async (_hostId, type) => type === 'emails' ? ids.slice(1).map((source_id) => ({ source_id })) : [],
			bulkRemoveDocuments: async (_hostId, type, removeIds) => removed.push([type, removeIds]),
			removeGraphLinks: async () => {},
			bulkIndexDocuments: async (_hostId, _type, docs) => repaired.push(...docs.map((doc) => doc._id)),
		});
		assert.deepEqual(outcome, { deleted: 1 });
		assert.deepEqual(actions, ids.slice(0, 3).map((_id) => ({ _id, host_id: 'host-1', in_trash: true, trashed_at })));
		assert.deepEqual(removed, [['notes', [ids[0]]]]);
		assert.deepEqual(repaired, [ids[1]]);
	});

	it('batches indexed-only existence checks and matches a legacy missing trash timestamp', async (t) => {
		const indexed = Array.from({ length: 251 }, (_, i) => ({ source_id: i.toString(16).padStart(24, '0') }));
		const batches = [];
		for (const Model of [Note, Memory, Url, Email]) {
			t.mock.method(Model, 'find', (filter) => {
				if (filter.in_trash) return chainFindIds(Model === Note ? ['legacy'] : []);
				batches.push(filter._id.$in.length);
				return { lean: async () => filter._id.$in.map((_id) => ({ _id, in_trash: true })) };
			});
		}
		t.mock.method(Note, 'findOneAndDelete', async (filter) => {
			assert.equal(filter.trashed_at, null);
			return { _id: 'legacy', host_id: 'host-1' };
		});
		const result = await emptyTrash('host-1', {
			exportTrashDocuments: async (_hostId, type) => type === 'notes' ? indexed : [],
			bulkRemoveDocuments: async (_hostId, _type, ids) => assert.deepEqual(ids, ['legacy']),
			removeGraphLinks: async () => {},
			bulkIndexDocuments: async () => assert.fail('new trash must be left alone'),
		});
		assert.deepEqual(batches, [250, 1]);
		assert.equal(result.deleted, 1);
	});

	it('stale permanent-delete repair preserves a concurrent live publication', async (t) => {
		const id = '507f1f77bcf86cd799439011';
		const old = { _id: id, host_id: 'host-1', in_trash: false, updatedAt: new Date(1) };
		let indexed = true;
		let chunks = [];
		t.mock.method(Note, 'findOneAndDelete', async () => null);
		t.mock.method(Note, 'findOne', () => ({ session(session) {
			assert.equal(session, 'retention-session');
			return this;
		}, read() { return this; }, lean: async () => {
			chunks = [{ id: 'fresh-live', in_trash: false }];
			return old;
		} }));
		t.mock.method(Note, 'updateMany', async (_filter, update) => { indexed = update.$set.is_indexed; });
		await assert.rejects(permanentDelete('host-1', 'notes', id, version, {
			removeGraphLinks: async (_host, ids) => assert.deepEqual(ids, []),
			bulkRemoveDocuments: async () => assert.fail('live rows must not receive broad source removal'),
			bulkIndexDocuments: async () => {
				indexed = true; // The fresh publisher marks after repair queues its older snapshot.
				return [{ id, success: false, error: 'stale' }];
			},
		}), { status: 409 });
		assert.equal(indexed, true);
		assert.deepEqual(chunks.map((chunk) => chunk.id), ['fresh-live']);
	});

	it('validates the full selection before any deletion', async (t) => {
		const remove = t.mock.method(Note, 'findOneAndDelete', () => assert.fail('unexpected delete'));
		const valid = { type: 'notes', id: sourceId, ...version };
		const other = { ...valid, id: '507f1f77bcf86cd799439012' };
		for (const bad of [null, valid, { ...other, type: 'invalid' }, { ...other, type: 'constructor' }, { ...other, id: 'bad' }, { ...other, updatedAt: undefined }, { ...other, trashed_at: null }, { ...other, trashed_at: '2026-01-01' }]) {
			await assert.rejects(batchPermanentDelete('host-1', [valid, bad]), { status: 400 });
		}
		await assert.rejects(permanentDelete('host-1', 'notes', sourceId), { status: 400 });
		assert.equal(remove.mock.callCount(), 0);
	});

	it('permanent delete is idempotent and always cleans the source ID', async (t) => {
		const calls = [];
		for (const model of [Memory, Url, Email]) t.mock.method(model, 'exists', () => ({ session() { return this; }, read: async () => null }));
		const deps = {
			bulkRemoveDocuments: async (host, type, ids) => calls.push([host, type, ids]),
			removeGraphLinks: async (host, ids) => calls.push([host, ids]),
		};
		t.mock.method(Note, 'findOneAndDelete', async filter => {
			assert.deepEqual(filter, { _id: sourceId, host_id: 'host-1', in_trash: true, trashed_at: new Date(version.trashed_at), updatedAt: new Date(version.updatedAt) });
			return calls.length ? null : { _id: sourceId, host_id: 'host-1' };
		});
		t.mock.method(Note, 'findOne', () => ({ session() { return this; }, read() { return this; }, lean: async () => null }));
		const first = await permanentDelete('host-1', 'notes', sourceId, version, deps);
		const second = await permanentDelete('host-1', 'notes', sourceId, version, deps);
		assert.deepEqual(first, { id: sourceId, deleted: true, missing: false });
		assert.deepEqual(second, { id: sourceId, deleted: false, missing: true });
		const cleanup = [['host-1', [sourceId]], ['host-1', 'notes', [sourceId]]];
		assert.deepEqual(calls, [...cleanup, ...cleanup]);
	});

	it('strict restore removes an orphan index entry and reports stale not-found', async () => {
		const originals = { findOneAndUpdate: Note.findOneAndUpdate, findOne: Note.findOne };
		const removeCalls = [];
		const graphCalls = [];
		const castError = Object.assign(new Error('invalid ObjectId'), { name: 'CastError' });
		Note.findOneAndUpdate = () => ({ lean: async () => { throw castError; }, then(resolve, reject) { return Promise.reject(castError).then(resolve, reject); } });

		try {
			await assert.rejects(
				() => restoreItem('host-1', 'notes', 'note-orphan', {
					bulkRemoveDocuments: async (hostId, type, ids) => removeCalls.push({ hostId, type, ids }),
					removeGraphLinks: async (hostId, ids) => graphCalls.push({ hostId, ids }),
				}),
				(err) => err.code === 'TRASH_ITEM_NOT_FOUND' && err.stale === true && err.message === 'Item no longer exists',
			);
			assert.deepEqual(removeCalls, [{ hostId: 'host-1', type: 'notes', ids: ['note-orphan'] }]);
			assert.deepEqual(graphCalls, [{ hostId: 'host-1', ids: ['note-orphan'] }]);
		} finally {
			Note.findOneAndUpdate = originals.findOneAndUpdate;
			Note.findOne = originals.findOne;
			if (originals.atomic) Note.findOneAndUpdate = originals.atomic;
		}
	});
});

it('manual permanent delete removes search content when graph cleanup fails', async (t) => {
	t.mock.method(Url, 'findOneAndDelete', async () => ({ _id: sourceId, host_id: 'tenant' }));
	const removed = [];
	const result = await permanentDelete('tenant', 'urls', sourceId, version, {
		removeGraphLinks: async () => { throw new Error('graph offline'); },
		bulkRemoveDocuments: async (...args) => removed.push(args),
	});
	assert.equal(result.deleted, true);
	assert.deepEqual(removed, [['tenant', 'urls', [sourceId]]]);
	assert.equal(t.pending.size, 1);
});

it('empty trash continues all types after graph failures', async (t) => {
	for (const Model of [Note, Memory, Url, Email]) {
		let deleted = false;
		t.mock.method(Model, 'findOneAndDelete', async () => { if (deleted) return null; deleted = true; return { _id: Model.modelName, host_id: 'tenant' }; });
		t.mock.method(Model, 'find', () => chainFindIds([Model.modelName]));
	}
	const removed = [];
	assert.deepEqual(await emptyTrash('tenant', {
		exportTrashDocuments: async () => [],
		removeGraphLinks: async () => { throw new Error('graph offline'); },
		bulkRemoveDocuments: async (_host, type) => removed.push(type),
	}), { deleted: 4 });
	assert.deepEqual(removed.sort(), ['emails', 'memory', 'notes', 'urls']);
	assert.equal(t.pending.size, 4);
});

it('replays search cleanup after an unlinked manual purge without deleting the source twice', async (t) => {
	const { runTrashRetentionCleanup } = await import('../services/trash_retention_service.js');
	const remove = t.mock.method(Note, 'findOneAndDelete', async () => ({ _id: sourceId, host_id: 'host' }));
	const committed = await permanentDelete('host', 'notes', sourceId, version, {
		removeGraphLinks: async () => {},
		bulkRemoveDocuments: async () => { throw new Error('offline'); },
	});
	assert.equal(committed.deleted, true);
	assert.equal(t.pending.size, 1);
	t.mock.method(Note, 'find', () => chainFindIds([]));
	const calls = [];
	const summary = await runTrashRetentionCleanup({
		models: { notes: { model: Note, tsType: 'notes' } },
		removeGraphLinks: async () => {},
		removeSearchDocuments: async (...args) => calls.push(args),
	});
	assert.deepEqual(summary.errors, []);
	assert.deepEqual(calls, [['host', 'notes', [sourceId]]]);
	assert.equal(remove.mock.callCount(), 1);
	assert.equal(t.pending.size, 0);
});

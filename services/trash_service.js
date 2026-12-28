import { bumpEmailListRevision } from '../modules/tenancy.js';
import { randomUUID } from 'node:crypto';
import mongoose from '../model/mongoose.js';
import { acquireProjectWrite, resolveRestoreProject } from './project_service.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { indexDocument, bulkIndexDocuments, bulkRemoveDocuments, exportTrashDocuments, listTrashDocuments } from '../modules/typesense.js';
import { emitToTenant } from '../modules/socket.js';
import * as audit from './audit_service.js';
import { invalidateGraphCache, removeLinksForItems } from './graph_service.js';
import { linkSavedEmail } from './email_ingest_service.js';
import { createLogger } from '../modules/logger.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { purgeVaultFile, syncStreamientItem } from './obsidian_sync_service.js';

const log = createLogger('trash');

export const TRASH_MODEL_MAP = {
	notes: { model: Note, tsType: 'notes' },
	memories: { model: Memory, tsType: 'memory' },
	urls: { model: Url, tsType: 'urls' },
	emails: { model: Email, tsType: 'emails' },
};
const TRASH_INCLUDE_FIELDS = {
	notes: 'id,source_id,title,project_id,in_trash,trashed_at,created_at,updated_at',
	memories: 'id,source_id,title,source,project_id,in_trash,trashed_at,created_at,updated_at',
	urls: 'id,source_id,title,url,description,tags,project_id,in_trash,trashed_at,created_at,updated_at',
	emails: 'id,source_id,subject,from,mailbox,project_id,in_trash,trashed_at,created_at,updated_at',
};

function eventTypeForTrashType(type) {
	return type === 'memories' ? 'memory' : type.slice(0, -1);
}

function getModelEntry(type) {
	const entry = TRASH_MODEL_MAP[type];
	if (!entry) throw new Error(`Invalid trash type: ${type}`);
	return entry;
}

function groupTrashItems(items) {
	const grouped = new Map();
	for (const item of items || []) {
		if (!item?.type || !item?.id) continue;
		if (!grouped.has(item.type)) grouped.set(item.type, []);
		grouped.get(item.type).push(item.id);
	}
	return grouped;
}

function dateFromTypesenseSeconds(value) {
	const number = Number(value || 0);
	if (!Number.isFinite(number) || number <= 0) return null;
	return new Date(number * 1000).toISOString();
}

function trashHitToItem(type, hit) {
	const doc = hit?.document || {};
	const id = String(doc.source_id || doc.id || '').trim();
	return {
		...doc,
		_id: id,
		id,
		_type: type,
		project: doc.project_id || '',
		trashed_at: null,
		createdAt: dateFromTypesenseSeconds(doc.created_at),
		updatedAt: null,
	};
}

function trashTypeForUnionDocument(doc, requestedTypes) {
	if (requestedTypes.length === 1) return requestedTypes[0];
	if (Object.hasOwn(doc, 'subject')) return 'emails';
	if (Object.hasOwn(doc, 'url')) return 'urls';
	if (Object.hasOwn(doc, 'source')) return 'memories';
	return 'notes';
}

function uniqueIds(ids) {
	return [...new Set((ids || []).map((value) => String(value || '')).filter(Boolean))];
}

async function findExisting(model, host_id, ids, fields) {
	const validIds = uniqueIds(ids).filter((id) => mongoose.isObjectIdOrHexString(id));
	const existing = [];
	for (let index = 0; index < validIds.length; index += 250) {
		existing.push(...await model.find({ _id: { $in: validIds.slice(index, index + 250) }, host_id }, fields).lean());
	}
	return existing;
}

async function cleanupGraphLinks(host_id, ids) {
	const values = uniqueIds(ids);
	if (!values.length) return;
	await removeLinksForItems(host_id, values);
}

async function markIndexPending(model, host_id, docs) {
	const ids = uniqueIds(docs.map((doc) => doc?._id));
	if (!ids.length) return;
	await model.updateMany({ _id: { $in: ids }, host_id }, { $set: { is_indexed: false } }, { timestamps: false });
}

// Notes, memories and URLs share the same Trash and vault publication path.
export async function trashSyncedItem(host_id, type, id, { conversationUndo, ...ctx }) {
	const { model, tsType } = getModelEntry(type);
	const resource = eventTypeForTrashType(type);
	const item = await mongoose.connection.transaction(async session => {
		await conversationUndo?.assertAccess(session);
		const deleted = await model.findOneAndUpdate(
			{ _id: id, host_id, in_trash: { $ne: true }, ...conversationUndo?.guard, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
			{ $set: { in_trash: true, trashed_at: new Date(), is_indexed: false, 'obsidian_source.export_pending': randomUUID() } },
			{ returnDocument: 'after', session },
		);
		if (deleted) await removeLinksForItems(host_id, [deleted._id], session);
		return deleted;
	});
	if (!item) return null;

	if (mongoose.connection.readyState === 1 && (tsType === 'notes' || tsType === 'memory')) {
		const { reconcileHealth } = await import('./memory_health_service.js');
		await reconcileHealth(host_id, tsType, [item]).catch((err) => log.warn({ ...(conversationUndo ? { error_code: err.code } : { err }), host_id, id }, 'Could not clear review after trash'));
	}

	// Publish the Trash anchor before clients refresh the index-backed badge.
	const warnings = [];
	const indexed = await indexDocument(host_id, tsType, item).catch(err => log.error({ ...(conversationUndo ? { error_code: err.code } : { err }), host_id, id }, 'Typesense trash index error'));
	if (!indexed?.success && indexed?.error !== 'stale') warnings.push('The Trash count will update when indexing finishes.');
	emitToTenant(host_id, resource + ':deleted', { _id: item._id, project: item.project, updatedAt: item.updatedAt, in_trash: true });
	invalidateGraphCache(host_id).catch(() => {});
	if (ctx.user_id) audit.log({ action: 'delete', resource, resource_id: id, host_id, ...ctx });
	try {
		await syncStreamientItem(resource, id, host_id, { item });
	} catch (err) {
		log.error({ ...(conversationUndo ? { error_code: err.code } : { err }), item_id: item._id }, 'Obsidian trash export deferred after saved deletion');
		warnings.push('Obsidian sync is pending.');
	}
	const result = item.toObject?.() ?? item;
	if (warnings.length) result.sync_warning = 'The item was moved to trash. ' + warnings.join(' ');
	return result;
}

async function restoreItemsByType(host_id, type, ids, deps = {}) {
	const { model, tsType } = getModelEntry(type);
	const bulkIndexFn = deps.bulkIndexDocuments || bulkIndexDocuments;
	const bulkRemoveFn = deps.bulkRemoveDocuments || bulkRemoveDocuments;
	const removeGraphLinks = deps.removeGraphLinks || cleanupGraphLinks;
	const docs = [];
	const currentDocs = [];
	const missingIds = [];

	for (const id of uniqueIds(ids)) {
		let doc;
		// Resolve the destination project before restoring so the write lease can
		// fence deleteProject from deactivating it mid-restore.
		let existing;
		try {
			existing = await model.findOneAndUpdate({ _id: id, host_id }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' });
		} catch (err) {
			if (err?.name !== 'CastError') throw err;
			existing = null;
		}
		if (!existing) {
			missingIds.push(id);
			continue;
		}
		// Resolve the destination before restoring so the write lease can fence
		// deleteProject. An already-inactive/missing original project falls back
		// to the host's active Default project; anything ambiguous fails closed.
		const destination = await resolveRestoreProject(host_id, existing.project);
		const { release, publish } = await acquireProjectWrite(host_id, destination);
		try {
			try {
				doc = await publish(async (session) => {
					const restored = await model.findOneAndUpdate(
						{ _id: id, host_id, in_trash: true },
						{ $set: { in_trash: false, is_indexed: false, ...(existing.obsidian_source?.file_id ? { 'obsidian_source.export_pending': randomUUID() } : {}), ...(String(destination) !== String(existing.project) ? { project: destination } : {}) }, $unset: { trashed_at: '' } },
						{ returnDocument: 'after', ...(session ? { session } : {}) },
					);
					if (restored && type === 'emails') await bumpEmailListRevision(host_id, session);
					return restored;
				});
			} catch (err) {
				if (err?.name !== 'CastError') throw err;
				doc = null;
			}
		} finally {
			await release();
		}
		if (doc) {
			if (type === 'emails' && await linkSavedEmail(doc, host_id)) {
				doc = { ...(doc.toObject?.() ?? doc), link_warning: 'Email restored. Some thread links could not be rebuilt.' };
			}
			docs.push(doc);
			continue;
		}
		currentDocs.push(existing);
	}

	const indexDocs = [...docs, ...currentDocs];
	if (indexDocs.length) {
		await markIndexPending(model, host_id, indexDocs);
		// bulkIndexDocuments now runs the shared claim/version-conditional
		// protocol, marking each row indexed only when its own claim + captured
		// version still holds.
		const results = await bulkIndexFn(host_id, tsType, indexDocs);
		const failed = results.filter((result) => !result.success);
		if (failed.length) log.error({ failed, type, host_id }, 'Typesense bulk restore index error');
		for (const doc of docs) {
			emitToTenant(host_id, `${eventTypeForTrashType(type)}:created`, doc);
			if (type === 'notes' && doc.obsidian_source?.file_id) await syncStreamientItem('note', doc._id, host_id, { item: doc });
			if (type === 'memories' && doc.obsidian_source?.file_id) await syncStreamientItem('memory', doc._id, host_id, { item: doc });
			if (type === 'urls' && doc.obsidian_source?.file_id) await syncStreamientItem('url', doc._id, host_id, { item: doc });
		}
	}
	if (missingIds.length) {
		await removeGraphLinks(host_id, missingIds).catch((err) => log.error({ err, type, host_id }, 'Trash graph cleanup failed'));
		await bulkRemoveFn(host_id, tsType, missingIds);
	}

	return { docs, currentIds: currentDocs.map((doc) => String(doc._id)), missingIds };
}

// A purged record can no longer carry its pending vault export. Keep the
// original binding in the same transaction until the file change is durable.
export async function deleteWithCleanup(type, model, filter, session) {
	if (!session) return mongoose.connection.transaction(tx => deleteWithCleanup(type, model, filter, tx));
	const projection = { _id: 1, host_id: 1, trashed_at: 1, 'obsidian_source.file_id': 1, 'obsidian_source.connection_id': 1 };
	const doc = await model.findOneAndDelete(filter, { session, projection, lean: true });
	if (!doc) return null;
	if (type === 'emails') await bumpEmailListRevision(doc.host_id, session);
	const row = { type, host_id: doc.host_id, source_id: doc._id };
	if (doc.obsidian_source?.file_id) Object.assign(row, { file_id: doc.obsidian_source.file_id, connection_id: doc.obsidian_source.connection_id, trashed_at: doc.trashed_at });
	const [saved] = await TrashCleanup.create([row], { session });
	return saved;
}

// Retention and committed selections can defer failed cleanup to the next sweep.
export async function cleanupDeletedItems(hostId, type, tsType, rows, ids, options, errors) {
	if (!ids.length) return;
	let referencesClean = true;
	const recordError = (operation, err) => {
		if (operation === 'graph_cleanup' || operation === 'typesense_cleanup') referencesClean = false;
		errors?.push({ type, operation, host_id: hostId, count: ids.length, message: err?.message || String(err) });
		log.error({ err, type, operation, host_id: hostId, count: ids.length }, 'Trash cleanup error');
	};
	// A failed operation leaves its receipt for the next run.
	try { await options.removeGraphLinks(hostId, ids); } catch (err) { recordError('graph_cleanup', err); }
	try {
		await options.removeSearchDocuments(hostId, tsType, ids);
	} catch (err) {
		if (!errors) throw err;
		recordError('typesense_cleanup', err);
	}
	const completed = [];
	for (const row of rows) {
		try {
			if (row.file_id) await purgeVaultFile(row);
			completed.push(row._id);
		} catch (err) { recordError('vault_cleanup', err); }
	}
	if (!referencesClean || !completed.length) return;
	try {
		await TrashCleanup.deleteMany({ host_id: hostId, type, _id: { $in: completed } });
	} catch (err) {
		recordError('cleanup_ack', err);
	}
}

function validatedSelection(items) {
	const invalid = () => Object.assign(new Error('Select each item once and include the exact trashed_at and updatedAt from Trash.'), { status: 400 });
	const exactDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
	if (!Array.isArray(items) || !items.length) throw invalid();
	const groups = new Map();
	const seen = new Set();
	for (const item of items) {
		const { type, id, trashed_at, updatedAt } = item || {};
		if (typeof type !== 'string' || !Object.hasOwn(TRASH_MODEL_MAP, type) || typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id)) throw invalid();
		const key = id.toLowerCase();
		if (seen.has(key) || !exactDate(trashed_at) || !exactDate(updatedAt)) throw invalid();
		seen.add(key);
		if (!groups.has(type)) groups.set(type, []);
		groups.get(type).push({ _id: key, trashed_at: new Date(trashed_at), updatedAt: new Date(updatedAt) });
	}
	return groups;
}

async function deleteSelection(host_id, groups, session) {
	const results = [];
	for (const [type, selection] of groups) {
		const { model, tsType } = getModelEntry(type);
		const receipts = [];
		const outcomes = [];
		for (const version of selection) {
			const id = version._id;
			const receipt = await deleteWithCleanup(type, model, { ...version, host_id, in_trash: true }, session);
			if (receipt) receipts.push(receipt);
			else {
				// A missing item is an idempotent retry. A changed item aborts the entire selection.
				const current = await model.findOne({ _id: id, host_id }).session(session).read('primary').lean();
				if (current) throw Object.assign(new Error('Trash changed. Refresh Trash and confirm your selection again.'), { status: 409, current, type });
				// Graph links are keyed by ID across types. Never clean a different record's links.
				for (const entry of Object.values(TRASH_MODEL_MAP)) {
					if (entry.model === model) continue;
					const mismatch = await entry.model.exists({ _id: id, host_id }).session(session).read('primary');
					if (mismatch) throw Object.assign(new Error('Trash item type does not match its ID.'), { status: 400 });
				}
			}
			outcomes.push({ id, deleted: !!receipt, missing: !receipt });
		}
		results.push({ type, tsType, receipts, outcomes });
	}
	return results;
}

export async function listTrash(host_id, { type, page = 1, limit = 50, offset } = {}, deps = {}) {
	const types = type ? [type] : Object.keys(TRASH_MODEL_MAP);
	const safePage = Math.max(1, Number(page) || 1);
	const safeLimit = Math.min(250, Math.max(1, Number(limit) || 50));
	const safeOffset = Number.isSafeInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : null;
	const listFn = deps.listTrashDocuments || listTrashDocuments;
	const typeByTsType = new Map(types.map((trashType) => [getModelEntry(trashType).tsType, trashType]));
	const includeFields = Object.fromEntries(types.map((trashType) => [getModelEntry(trashType).tsType, TRASH_INCLUDE_FIELDS[trashType]]));
	const result = await listFn(host_id, [...typeByTsType.keys()], { union: true, page: safePage, perPage: safeLimit, offset: safeOffset, sort_by: 'trashed_at:desc', include_fields: includeFields });
	const items = (result.hits || []).map((hit) => trashHitToItem(trashTypeForUnionDocument(hit?.document || {}, types), hit));

	// Search timestamps have second precision. Return the displayed title and exact deletion
	// time from the same source record, with at most one projected lookup per type per page.
	await Promise.all(types.map(async (kind) => {
		const rows = items.filter(item => item._type === kind);
		const docs = await findExisting(getModelEntry(kind).model, host_id, rows.map(item => item.id), 'in_trash trashed_at updatedAt title subject url');
		const byId = new Map(docs.map(doc => [String(doc._id), doc]));
		for (const row of rows) {
			const doc = byId.get(row.id);
			row.updatedAt = doc?.updatedAt?.toISOString() ?? null;
			row.trashed_at = doc?.in_trash ? doc.trashed_at?.toISOString() ?? null : null;
			if (doc?.in_trash) {
				for (const field of ['title', 'subject', 'url']) if (Object.hasOwn(doc, field)) row[field] = doc[field];
			}
		}
	}));

	return {
		items,
		total: Number(result.found || 0),
	};
}

export async function restoreItem(host_id, type, id, deps = {}) {
	const outcome = await restoreItemsByType(host_id, type, [id], deps);
	if (outcome.docs[0]) return outcome.docs[0];
	const err = new Error(outcome.missingIds.length ? 'Item no longer exists' : 'Item is no longer in trash');
	err.code = 'TRASH_ITEM_NOT_FOUND';
	err.stale = true;
	throw err;
}

export async function permanentDelete(host_id, type, id, { trashed_at, updatedAt } = {}, deps = {}) {
	const results = await batchPermanentDelete(host_id, [{ type, id, trashed_at, updatedAt }], deps);
	return results[0];
}

export async function batchRestore(host_id, items, deps = {}) {
	const results = [];
	for (const [type, ids] of groupTrashItems(items).entries()) {
		const outcome = await restoreItemsByType(host_id, type, ids, deps);
		results.push(...outcome.docs);
	}
	emitToTenant(host_id, 'counts:refresh');
	return results;
}

export async function batchPermanentDelete(host_id, items, deps = {}) {
	const groups = validatedSelection(items);
	let committed;
	try {
		committed = await mongoose.connection.transaction(session => deleteSelection(host_id, groups, session));
	} catch (err) {
		if (err.status === 409 && err.current && !err.current.in_trash) {
			const { model, tsType } = getModelEntry(err.type);
			const index = deps.bulkIndexDocuments || bulkIndexDocuments;
			await markIndexPending(model, host_id, [err.current]);
			await index(host_id, tsType, [err.current], { removeExisting: false });
		}
		throw err;
	}

	// External cleanup runs only after commit. Pending receipts survive a failed cleanup.
	const options = { removeGraphLinks: deps.removeGraphLinks || cleanupGraphLinks, removeSearchDocuments: deps.bulkRemoveDocuments || bulkRemoveDocuments };
	for (const { type, tsType, receipts, outcomes } of committed) {
		const ids = outcomes.map(item => item.id);
		await cleanupDeletedItems(host_id, type, tsType, receipts, ids, options, []);
		for (const id of ids) emitToTenant(host_id, `${eventTypeForTrashType(type)}:deleted`, { _id: id });
	}
	return committed.flatMap(group => group.outcomes);
}

export async function emptyTrash(host_id, deps = {}) {
	const exportFn = deps.exportTrashDocuments || exportTrashDocuments;
	const bulkRemoveFn = deps.bulkRemoveDocuments || bulkRemoveDocuments;
	const bulkIndexFn = deps.bulkIndexDocuments || bulkIndexDocuments;
	const removeGraphLinks = deps.removeGraphLinks || cleanupGraphLinks;
	let deleted = 0;

	// Capture every type before deleting the first item. A restore followed by
	// another trash operation must not make the same ID eligible a second time.
	const startedAt = new Date();
	const snapshots = await Promise.all(Object.entries(TRASH_MODEL_MAP).map(async ([type, { model, tsType }]) => {
		const candidates = await model.find({ host_id, in_trash: true, $or: [{ trashed_at: { $lt: startedAt } }, { trashed_at: null }] }).select('_id trashed_at').lean();
		return { type, model, tsType, candidates };
	}));

	for (const { type, model, tsType, candidates } of snapshots) {
		const indexedDocs = await exportFn(host_id, tsType);
		const indexedIds = uniqueIds(indexedDocs.map((doc) => doc.source_id || doc.id));
		const receipts = [];
		for (const { _id, trashed_at } of candidates) {
			const receipt = await deleteWithCleanup(type, model, { _id, host_id, in_trash: true, trashed_at: trashed_at ?? null });
			if (receipt) receipts.push(receipt);
		}

		const mongoIds = receipts.map((row) => String(row.source_id));
		const deletedIds = new Set(mongoIds);
		const candidateIds = uniqueIds([...indexedIds, ...mongoIds]);
		const remainingDocs = await findExisting(model, host_id, indexedIds.filter((id) => !deletedIds.has(id)));
		const remainingIds = new Set(remainingDocs.map((doc) => String(doc._id)));
		const absentIds = candidateIds.filter((id) => !remainingIds.has(id));
		await cleanupDeletedItems(host_id, type, tsType, receipts, absentIds, { removeGraphLinks, removeSearchDocuments: bulkRemoveFn });
		// Repair stale index entries for restored items. Leave new trash alone.
		const restored = remainingDocs.filter((doc) => !doc.in_trash);
		if (restored.length) {
			await markIndexPending(model, host_id, restored);
			await bulkIndexFn(host_id, tsType, restored, { removeExisting: false });
		}
		for (const id of absentIds) emitToTenant(host_id, `${eventTypeForTrashType(type)}:deleted`, { _id: id });
		deleted += absentIds.length;
	}

	return { deleted };
}

export async function getTrashCount(host_id, deps = {}) {
	const listFn = deps.listTrashDocuments || listTrashDocuments;
	const tsTypes = Object.values(TRASH_MODEL_MAP).map((entry) => entry.tsType);
	const results = await listFn(host_id, tsTypes, { perPage: 1, include_fields: 'id,source_id' });
	return Object.values(results).reduce((sum, result) => sum + Number(result.found || 0), 0);
}

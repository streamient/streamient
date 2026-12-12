import { attachItemHtml } from '../modules/item_html.js';
import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { Memory } from '../model/memory.js';
import mongoose from '../model/mongoose.js';
import { searchCollection, indexDocument, removeDocument } from '../modules/typesense.js';
import { emitToTenant } from '../modules/socket.js';
import { invalidateGraphCache, removeLinksForItem } from './graph_service.js';
import * as audit from './audit_service.js';
import { createLogger } from '../modules/logger.js';
import { syncStreamientItem } from './obsidian_sync_service.js';

const log = createLogger('memory');
const DEFAULT_TAG_SUGGESTION_LIMIT = 50;
const MAX_TAG_SUGGESTION_LIMIT = 100;
const GENERATED_TAG_REGEX = /^(?:[a-z0-9-]+-id-[a-f0-9]{24}|[a-f0-9]{24})$/i;

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTagLimit(value) {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_TAG_SUGGESTION_LIMIT;
	return Math.min(parsed, MAX_TAG_SUGGESTION_LIMIT);
}

function maybeObjectId(value) {
	if (!value || typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) return value;
	return new mongoose.Types.ObjectId(value);
}

export async function storeMemory(userId, host_id, data, ctx = {}) {
	const { projectId: project, release, publish } = await acquireProjectWrite(host_id, data.project, ctx);
	let mem;
	try {
		mem = await publish(async (session) => {
			const payload = {
				title: data.title,
				content: data.content || '',
				tags: data.tags || [],
				source: data.source || '',
				project,
				owner: userId,
				host_id,
				is_indexed: false,
			};
			if (session) return (await Memory.create([payload], { session }))[0];
			return Memory.create(payload);
		});
	} finally {
		await release();
	}

	emitToTenant(host_id, 'memory:created', attachItemHtml('memory', mem));
	invalidateGraphCache(host_id).catch(() => {});
	audit.log({ action: 'create', resource: 'memory', resource_id: mem._id.toString(), user_id: userId, host_id, ...ctx });
	await syncStreamientItem('memory', mem._id, host_id, { item: mem }).catch((err) => log.error({ err, memory_id: mem._id }, 'Obsidian memory export deferred'));
	return attachItemHtml('memory', mem);
}

export async function listMemories(host_id, projectId, { page = 1, limit = 50, offset, mcp = false } = {}) {
	const start = offset === undefined ? (page - 1) * limit : Number(offset);
	if (!Number.isSafeInteger(start) || start < 0) throw Object.assign(new Error('offset must be a nonnegative integer'), { status: 400 });
	const query = { host_id, in_trash: { $ne: true } };
	if (projectId) query.project = maybeObjectId(projectId);

	const docs = await Memory.aggregate([
		{ $match: query },
		{ $addFields: { list_date: { $ifNull: ['$git_commit.committed_at', '$updatedAt'] } } },
		{ $sort: { list_date: -1, updatedAt: -1, _id: -1 } },
		{ $skip: start },
		{ $limit: limit },
		{ $project: { list_date: 0 } },
	]);
	return mcp ? docs : docs.map((doc) => attachItemHtml('memory', doc));
}

export async function getMemory(host_id, memoryId, { mcp = false } = {}) {
	if (mcp) return Memory.findOne({ _id: memoryId, host_id, in_trash: { $ne: true } }).lean();
	return attachItemHtml('memory', await Memory.findOne({ _id: memoryId, host_id }));
}

export async function updateMemory(host_id, memoryId, data, ctx = {}) {
	const linked = await Memory.findOne({ _id: memoryId, host_id, in_trash: { $ne: true } }).select('obsidian_source project').lean();
	if (!linked) return null;
	await requireActiveProject(host_id, data.project !== undefined ? data.project : linked.project);
	if (linked?.obsidian_source?.file_id && data.markdown_content !== undefined) {
		const record = await syncStreamientItem('memory', memoryId, host_id, { markdown: String(data.markdown_content), returnRecord: true, expectedUpdatedAt: ctx.expected_updated_at });
		if (!record) throw Object.assign(new Error('The linked Markdown could not be saved. Check the Obsidian connection and try again.'), { status: 409, code: 'obsidian_sync_unavailable' });
		if (ctx.channel === 'mcp') return { ...(record.toObject?.() ?? record), markdown_content: String(data.markdown_content) };
		return attachItemHtml('memory', record);
	}
	const update = {};
	if (data.title !== undefined) update.title = data.title;
	if (data.content !== undefined) update.content = data.content;
	if (data.tags !== undefined) update.tags = data.tags;
	if (data.source !== undefined) update.source = data.source;
	if (data.project !== undefined) update.project = data.project;
	if (!Object.keys(update).length) throw Object.assign(new Error('Provide at least one memory field to update.'), { status: 400, code: 'empty_memory_update' });
	update.is_indexed = false;
	if (ctx.expected_updated_at) update.updatedAt = new Date(Math.max(Date.now(), Date.parse(ctx.expected_updated_at) + 1));

	const before = ctx.user_id ? await Memory.findOne({ _id: memoryId, host_id }).lean() : null;

	// A move must hold the destination project's write lease across the update,
	// fenced atomically with the record write so a deactivated project is rejected.
	const write = data.project !== undefined ? await acquireProjectWrite(host_id, data.project) : null;
	let mem;
	try {
		const apply = (session) => Memory.findOneAndUpdate(
			{ _id: memoryId, host_id, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
			{ $set: update },
			{ returnDocument: 'after', ...(ctx.expected_updated_at ? { timestamps: false } : {}), ...(session ? { session } : {}) },
		);
		mem = write ? await write.publish(apply) : await apply();
	} finally {
		if (write) await write.release();
	}

	let syncWarning;
	if (mem) {
		removeDocument(host_id, 'memory', memoryId, { claim: mem.index_claim || null }).catch((err) => log.error({ err }, 'Typesense remove error'));
		emitToTenant(host_id, 'memory:updated', attachItemHtml('memory', mem));
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) {
			const details = audit.diffSnapshot(before, mem);
			audit.log({ action: 'update', resource: 'memory', resource_id: memoryId, host_id, details, ...ctx });
		}
		await syncStreamientItem('memory', memoryId, host_id, { item: mem }).catch((err) => { log.error({ err, item_id: mem._id }, 'Obsidian export deferred after saved update'); syncWarning = 'The item was saved; Obsidian sync is pending.'; });
	}

	const result = attachItemHtml('memory', mem);
	if (syncWarning && result) result.sync_warning = syncWarning;
	return result;
}

export async function deleteMemory(host_id, memoryId, ctx = {}) {
	const mem = await Memory.findOneAndUpdate(
		{ _id: memoryId, host_id, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
		{ $set: { in_trash: true, trashed_at: new Date(), is_indexed: false } },
		{ returnDocument: 'after' },
	);
	let syncWarning;
	if (mem) {
		indexDocument(host_id, 'memory', mem).catch((err) => log.error({ err }, 'Typesense trash index error'));
		removeLinksForItem(host_id, memoryId).catch((err) => log.error({ err }, 'Remove links error'));
		emitToTenant(host_id, 'memory:deleted', { _id: mem._id, project: mem.project, updatedAt: mem.updatedAt, in_trash: true });
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) audit.log({ action: 'delete', resource: 'memory', resource_id: memoryId, host_id, ...ctx });
		await syncStreamientItem('memory', memoryId, host_id, { item: mem }).catch((err) => { log.error({ err, item_id: mem._id }, 'Obsidian trash export deferred after saved deletion'); syncWarning = 'The item was moved to trash; Obsidian sync is pending.'; });
	}
	const result = attachItemHtml('memory', mem);
	if (syncWarning && result) result.sync_warning = syncWarning;
	return result;
}

export async function recallMemory(host_id, query, options = {}) {
	return searchCollection(host_id, 'memory', query, {
		queryBy: 'embedding',
		...options,
	});
}

export async function suggestMemoryTags(host_id, options = {}) {
	const limit = normalizeTagLimit(options.limit);
	const query = String(options.query || options.q || '').trim();
	const projectId = options.projectId || options.project_id || options.project;
	const tagPrefix = query ? `^${escapeRegExp(query)}` : null;
	const match = { host_id, in_trash: { $ne: true } };

	if (projectId) match.project = maybeObjectId(projectId);
	if (tagPrefix) match.tags = { $regex: tagPrefix, $options: 'i' };

	const tagMatches = [
		{ tag: { $ne: '' } },
		{ tag: { $not: GENERATED_TAG_REGEX } },
	];

	if (tagPrefix) tagMatches.push({ tag: { $regex: tagPrefix, $options: 'i' } });

	const rows = await Memory.aggregate([
		{ $match: match },
		{ $unwind: '$tags' },
		{ $project: { tag: { $trim: { input: { $ifNull: ['$tags', ''] } } }, updatedAt: 1 } },
		{ $match: { $and: tagMatches } },
		{ $group: { _id: '$tag', count: { $sum: 1 }, last_used_at: { $max: '$updatedAt' } } },
		{ $sort: { count: -1, last_used_at: -1, _id: 1 } },
		{ $limit: limit },
		{ $project: { _id: 0, tag: '$_id' } },
	]);

	return rows.map(row => row.tag).filter(Boolean);
}

export async function countMemories(host_id) {
	return Memory.countDocuments({ host_id, in_trash: { $ne: true } });
}

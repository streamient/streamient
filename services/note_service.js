import { randomUUID } from 'node:crypto';
import { plainTextFromHtml } from '../modules/html_text.js';
import { attachItemHtml } from '../modules/item_html.js';
import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { Note } from '../model/note.js';
import { textWindowProjection } from '../model/mongoose.js';
import { searchCollection, indexDocument, removeDocument } from '../modules/typesense.js';
import { emitToTenant } from '../modules/socket.js';
import { invalidateGraphCache, removeLinksForItem } from './graph_service.js';
import * as audit from './audit_service.js';
import { createLogger } from '../modules/logger.js';
import { syncStreamientItem, validateMarkdownUpdate } from './obsidian_sync_service.js';
import { mcpIdempotencyKey, normalizeMcpWriteTags, publishMcpCreate } from './mcp_write_service.js';

const log = createLogger('note');

function noteSearchText(data, ctx) {
	if (ctx.channel === 'mcp' && data.content) return plainTextFromHtml(data.content);
	return data.text_content ?? plainTextFromHtml(data.content);
}

export async function createNote(userId, host_id, data, { idempotency_key, ...ctx } = {}) {
	ctx.signal?.throwIfAborted();
	await ctx.assertOwnership?.();
	const tags = normalizeMcpWriteTags(data.tags, ctx);
	const key = mcpIdempotencyKey({ idempotency_key, channel: ctx.channel });
	const write = await acquireProjectWrite(host_id, data.project, ctx);
	const project = write.projectId;
	let result;
	try {
		const payload = { ...(ctx.idempotency_id ? { _id: ctx.idempotency_id } : {}), title: data.title, content: data.content || '', text_content: noteSearchText(data, ctx), tags: tags || [], project, owner: userId, host_id, is_indexed: false };
		const persist = async (session) => {
			ctx.signal?.throwIfAborted();
			if (!session) await ctx.assertOwnership?.();
			if (ctx.idempotency_id) return Note.findOneAndUpdate({ _id: ctx.idempotency_id, host_id, project }, { $setOnInsert: { ...payload, createdAt: new Date(), updatedAt: new Date() } }, { upsert: true, returnDocument: 'after', session, timestamps: false }).lean();
			if (session) return (await Note.create([payload], { session }))[0];
			return Note.create(payload);
		};
		result = await publishMcpCreate(Note, write, payload, key, persist);
	} finally {
		await write.release();
	}
	ctx.signal?.throwIfAborted();
	await ctx.assertOwnership?.();

	const { item: note, duplicate } = result;
	if (duplicate) return { ...(ctx.compact ? note : attachItemHtml('note', note)), duplicate: true };
	const value = note.toObject?.() ?? note;
	const rendered = attachItemHtml('note', { ...value });
	const response = ctx.compact ? value : rendered;
	emitToTenant(host_id, 'note:created', rendered);
	invalidateGraphCache(host_id).catch(() => {});
	audit.log({ action: 'create', resource: 'note', resource_id: note._id.toString(), user_id: userId, host_id, ...ctx });
	return syncStreamientItem('note', note._id, host_id, { item: note }).then(() => response).catch((err) => {
		log.error({ err, note_id: note._id }, 'Obsidian note export deferred');
		return { ...response, sync_warning: 'The item was saved. Obsidian sync is pending.' };
	});
}

export async function listNotes(host_id, projectId, { page = 1, limit = 50, offset, mcp = false } = {}) {
	const start = offset === undefined ? (page - 1) * limit : Number(offset);
	if (!Number.isSafeInteger(start) || start < 0) throw Object.assign(new Error('offset must be a nonnegative integer'), { status: 400 });
	const query = { host_id, in_trash: { $ne: true } };
	if (projectId) query.project = projectId;

	const docs = await Note.find(query)
		.select(mcp ? 'title project tags updatedAt' : '-content')
		.sort({ updatedAt: -1, _id: -1 })
		.skip(start)
		.limit(limit)
		.lean();
	return mcp ? docs : docs.map((doc) => attachItemHtml('note', doc));
}

export async function getNote(host_id, noteId, { mcp = false, range } = {}) {
	if (mcp) {
		const query = Note.findOne({ _id: noteId, host_id, in_trash: { $ne: true } });
		if (!range) {
			const note = await query.select('+obsidian_source.export_pending').lean();
			if (note?.obsidian_source) {
				if (note.obsidian_source.export_pending) note.sync_warning = 'Vault export pending. Read this note again before editing Markdown.';
				delete note.obsidian_source.export_pending;
			}
			return note;
		}
		// Only legacy HTML-only notes need a local conversion before pagination.
		const legacy_html = { $cond: [{ $eq: [{ $ifNull: ['$text_content', ''] }, ''] }, '$content', '$$REMOVE'] };
		const note = await query.select({ title: 1, project: 1, tags: 1, updatedAt: 1, createdAt: 1, 'obsidian_source.connection_id': 1, 'obsidian_source.file_id': 1, legacy_html, ...textWindowProjection('$text_content', range) }).lean();
		if (!note || note.legacy_html === undefined) return note;
		const { legacy_html: html, total_chars, ...metadata } = note;
		return { ...metadata, text_content: plainTextFromHtml(html) };
	}
	return attachItemHtml('note', await Note.findOne({ _id: noteId, host_id }));
}

export async function updateNote(host_id, noteId, data, ctx = {}) {
	const tags = normalizeMcpWriteTags(data.tags, ctx);
	const requiresUnlinked = ctx.channel === 'mobile' || ((data.content !== undefined || data.text_content !== undefined) && data.markdown_content === undefined);
	const textOnly = data.text_content !== undefined && data.content === undefined && data.markdown_content === undefined;
	const linked = await Note.findOne({ _id: noteId, host_id, in_trash: { $ne: true } }).select(textOnly ? 'obsidian_source project content' : 'obsidian_source project').lean();
	if (!linked) return null;
	await requireActiveProject(host_id, data.project !== undefined ? data.project : linked.project);
	if (!linked.obsidian_source?.file_id && data.markdown_content !== undefined) throw Object.assign(new Error('Use content for an ordinary note. Only linked notes accept markdown_content.'), { status: 400, code: 'markdown_requires_linked_note' });
	const markdownRequired = () => {
		const err = new Error(ctx.channel === 'mobile' ? 'Edit this Obsidian-synced note in Obsidian or in the Streamient web app.' : 'Obsidian-synced notes must be edited as Markdown');
		err.status = 409;
		err.code = 'markdown_required';
		throw err;
	};
	if (linked.obsidian_source?.file_id && requiresUnlinked) markdownRequired();
	if (linked?.obsidian_source?.file_id && data.markdown_content !== undefined) {
		validateMarkdownUpdate(data);
		const record = await syncStreamientItem('note', noteId, host_id, { markdown: String(data.markdown_content), returnRecord: true, expectedUpdatedAt: ctx.expected_updated_at });
		if (!record) throw Object.assign(new Error('The linked Markdown could not be saved. Check the Obsidian connection and try again.'), { status: 409, code: 'obsidian_sync_unavailable' });
		if (ctx.channel === 'mcp') return { ...(record.toObject?.() ?? record), markdown_content: String(data.markdown_content) };
		return attachItemHtml('note', record);
	}
	if (textOnly && linked.content) throw Object.assign(new Error('Update content to change a formatted note.'), { status: 400, code: 'note_content_required' });
	const update = {};
	if (data.title !== undefined) update.title = data.title;
	if (data.content !== undefined) update.content = data.content;
	if (data.content !== undefined || data.text_content !== undefined) update.text_content = noteSearchText(data, ctx);
	if (tags !== undefined) update.tags = tags;
	if (data.project !== undefined) update.project = data.project;
	if (!Object.keys(update).length) throw Object.assign(new Error('Provide at least one note field to update.'), { status: 400, code: 'empty_note_update' });
	update.is_indexed = false;
	if (linked.obsidian_source?.file_id) update['obsidian_source.export_pending'] = randomUUID();
	const expectedUpdatedAt = ctx.expected_updated_at ? new Date(ctx.expected_updated_at) : null;
	// Advance the version even when two guarded requests land in the same millisecond.
	if (expectedUpdatedAt) update.updatedAt = new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1));

	const before = ctx.user_id ? await Note.findOne({ _id: noteId, host_id }).lean() : null;

	// A move must hold the destination project's write lease across the update,
	// fenced atomically with the record write so a deactivated project is rejected.
	const write = data.project !== undefined ? await acquireProjectWrite(host_id, data.project) : null;
	let note;
	try {
		const apply = (session) => Note.findOneAndUpdate(
			{ _id: noteId, host_id, ...(ctx.expected_project ? { project: ctx.expected_project } : {}), in_trash: { $ne: true }, ...(textOnly ? { content: { $in: ['', null] } } : {}), ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}), ...(requiresUnlinked ? { 'obsidian_source.file_id': null } : {}) },
			{ $set: update },
			{ returnDocument: 'after', ...(expectedUpdatedAt ? { timestamps: false } : {}), ...(session ? { session } : {}) },
		);
		note = write ? await write.publish(apply) : await apply();
	} finally {
		if (write) await write.release();
	}

	// A first export binds the file without changing updatedAt. Report a conflict for unversioned edits too.
	if (!note && requiresUnlinked && !expectedUpdatedAt) {
		const current = await Note.findOne({ _id: noteId, host_id, in_trash: { $ne: true } }).select('obsidian_source.file_id').lean();
		if (current?.obsidian_source?.file_id) markdownRequired();
	}
	if (!note) return note;
	const value = note.toObject?.() ?? note;
	const rendered = attachItemHtml('note', { ...value });
	const response = ctx.compact ? value : rendered;
	removeDocument(host_id, 'notes', noteId, { claim: note.index_claim || null }).catch((err) => log.error({ err }, 'Typesense remove error'));
	emitToTenant(host_id, 'note:updated', rendered);
	invalidateGraphCache(host_id).catch(() => {});
	if (ctx.user_id) {
		const details = audit.diffSnapshot(before, note);
		audit.log({ action: 'update', resource: 'note', resource_id: noteId, host_id, details, ...ctx });
	}
	return syncStreamientItem('note', noteId, host_id, { item: note }).then(() => response).catch((err) => {
		log.error({ err, item_id: note._id }, 'Obsidian export deferred after saved update');
		return { ...response, sync_warning: 'The item was saved. Obsidian sync is pending.' };
	});
}

export async function deleteNote(host_id, noteId, ctx = {}) {
	const note = await Note.findOneAndUpdate(
		{ _id: noteId, host_id, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
		{ $set: { in_trash: true, trashed_at: new Date(), is_indexed: false, 'obsidian_source.export_pending': randomUUID() } },
		{ returnDocument: 'after' },
	);
	let syncWarning;
	if (note) {
		await indexDocument(host_id, 'notes', note).catch((err) => log.error({ err }, 'Typesense trash index error'));
		removeLinksForItem(host_id, noteId).catch((err) => log.error({ err }, 'Remove links error'));
		emitToTenant(host_id, 'note:deleted', { _id: note._id, project: note.project, updatedAt: note.updatedAt, in_trash: true });
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) audit.log({ action: 'delete', resource: 'note', resource_id: noteId, host_id, ...ctx });
		await syncStreamientItem('note', noteId, host_id, { item: note }).catch((err) => { log.error({ err, item_id: note._id }, 'Obsidian trash export deferred after saved deletion'); syncWarning = 'The item was moved to trash; Obsidian sync is pending.'; });
	}
	const result = ctx.compact ? note && { ...(note.toObject?.() ?? note) } : attachItemHtml('note', note);
	if (syncWarning && result) result.sync_warning = syncWarning;
	return result;
}

export async function searchNotes(host_id, query, options = {}) {
	return searchCollection(host_id, 'notes', query, {
		queryBy: 'embedding',
		...options,
	});
}

export async function countNotes(host_id) {
	return Note.countDocuments({ host_id, in_trash: { $ne: true } });
}

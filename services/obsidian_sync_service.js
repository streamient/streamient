import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { acquireTenantWork } from '../modules/tenancy.js';
import crypto from 'node:crypto';
import path from 'node:path';
import matter from 'gray-matter';
import { Lexer, parseDocument, stringify } from 'yaml';
import { isDeepStrictEqual } from 'node:util';
import { marked } from 'marked';
import striptags from 'striptags';
import { noteMarkdownBody, parseFrontmatter } from '../modules/markdown.js';
import sanitizeHtml from 'sanitize-html';

import config from '../config.js';
import mongoose, { queryForSave } from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { ObsidianConnection } from '../model/obsidian_connection.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import { ObsidianChange } from '../model/obsidian_change.js';
import { ObsidianRevision } from '../model/obsidian_revision.js';
import { ObsidianUpload } from '../model/obsidian_upload.js';
import { ObsidianManifestBatch } from '../model/obsidian_manifest_batch.js';
import { ObsidianBlob } from '../model/obsidian_blob.js';
import { detectFileType } from '../modules/file_detect.js';
import { normalizeUrl } from '../modules/screenshot.js';
import { emitToTenant } from '../modules/socket.js';
import { getMongoCoordinator } from '../modules/cache.js';
import { MongoQueue, MongoWorker } from '../modules/mongo_queue.js';
import { extractText } from './import_service.js';
import { invalidateGraphCache, removeLinksForItem } from './graph_service.js';
import { materializeBlob, readBlobBuffer, storeBuffer, deleteConnectionUploads } from './obsidian_blob_service.js';
import { removeDocumentsByFilter } from '../modules/typesense.js';
import * as audit from './audit_service.js';
import { createLogger } from '../modules/logger.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const log = createLogger('obsidian-sync');

// Socket events produced inside a commit transaction are buffered per attempt and flushed
// only after the transaction commits, so an aborted/retried attempt can never emit a
// phantom created/updated/deleted event.
const emitBuffer = new AsyncLocalStorage();

function bufferedEmit(hostId, event, payload) {
	const buffer = emitBuffer.getStore();
	if (buffer) buffer.push({ hostId, event, payload });
	else emitToTenant(hostId, event, payload);
}

export const OBSIDIAN_CONFLICT_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const OBSIDIAN_REVISION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const OBSIDIAN_CHANGE_PAGE_SIZE = 250;
export const OBSIDIAN_EXTRACTION_QUEUE = 'obsidian-file-extraction';
export const OBSIDIAN_MANIFEST_BATCH_SIZE = 500;
export const OBSIDIAN_MANIFEST_EXPIRY_MS = 60 * 60 * 1000;
export const OBSIDIAN_MAX_MANIFEST_BATCHES = 200;
export const OBSIDIAN_SCOPE_MAX_PATHS = 1000;
export const OBSIDIAN_REMOTE_BATCH_SIZE = 2000;
export const OBSIDIAN_EXPORT_BATCH_SIZE = 25;
export const OBSIDIAN_RELOCATION_BATCH_SIZE = 50;

const EXCLUDED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const EXTRACTABLE_KINDS = new Set(['canvas', 'base', 'document']);
const DOCUMENT_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'txt', 'rtf', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'html', 'htm']);
const IMAGE_EXTENSIONS = new Set(['bmp', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'heic']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', '3gp', 'flac', 'ogg', 'oga', 'opus']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogv', 'mov', 'mkv']);

export class ObsidianSyncError extends Error {
	constructor(message, status = 400, code = 'invalid_sync_request') {
		super(message);
		this.status = status;
		this.code = code;
	}
}

// A concurrent writer committed the same file first. The losing caller reloads and re-arbitrates newest-wins.
class ObsidianFileRevisionLostError extends Error {
	constructor(fileId, baseRevision) {
		super(`Obsidian file revision changed concurrently (${fileId}:${baseRevision})`);
		this.name = 'ObsidianFileRevisionLostError';
	}
}

export function normalizeVaultPath(value) {
	const raw = String(value || '').replace(/\\/g, '/').trim();
	if (!raw || raw.startsWith('/') || raw.includes('\0')) throw new ObsidianSyncError('Vault path must be relative', 400, 'invalid_path');
	const normalized = path.posix.normalize(raw).replace(/^\.\//, '');
	if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) throw new ObsidianSyncError('Vault path escapes the vault', 400, 'invalid_path');
	if (normalized.length > 1024) throw new ObsidianSyncError('Vault path is too long', 400, 'invalid_path');
	return normalized;
}

export function isExcludedVaultPath(value) {
	const normalized = normalizeVaultPath(value);
	const parts = normalized.split('/');
	if (EXCLUDED_NAMES.has(parts.at(-1))) return true;
	if (parts.some((part) => part.startsWith('.'))) return true;
	return /(?:^|\/)(?:~[^/]+|[^/]+\.tmp|[^/]+\.temp|[^/]+\.swp)$/.test(normalized);
}

function exportFolder(value) {
	const folder = normalizeVaultPath(value);
	if (isExcludedVaultPath(`${folder}/file.md`)) throw new ObsidianSyncError('Choose a visible folder for synchronization', 400, 'path_excluded');
	return folder;
}

function normalizeScopePaths(value, label) {
	const values = Array.isArray(value) ? value : [];
	if (values.length > OBSIDIAN_SCOPE_MAX_PATHS) throw new ObsidianSyncError(`${label} may contain at most ${OBSIDIAN_SCOPE_MAX_PATHS} paths`, 400, 'scope_too_large');
	return values.map((entry) => {
		if (!entry || typeof entry !== 'object') throw new ObsidianSyncError(`${label} entries must be objects`, 400, 'invalid_scope');
		const path = normalizeVaultPath(entry.path);
		if (isExcludedVaultPath(path)) throw new ObsidianSyncError(`${label} contains an excluded path`, 400, 'invalid_scope');
		const kind = entry.kind === 'file' ? 'file' : entry.kind === 'folder' ? 'folder' : '';
		if (!kind) throw new ObsidianSyncError(`${label} entries require kind file or folder`, 400, 'invalid_scope');
		return { path, kind };
	});
}

function normalizeSyncScope(value, connection) {
	if (value === undefined || value === null) return null;
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ObsidianSyncError('scope must be an object', 400, 'invalid_scope');
	const vaultMode = ['off', 'selected', 'all'].includes(value.vault_mode) ? value.vault_mode : '';
	if (!vaultMode) throw new ObsidianSyncError('scope.vault_mode must be off, selected, or all', 400, 'invalid_scope');
	const selectedPaths = normalizeScopePaths(value.selected_paths, 'scope.selected_paths');
	const excludedPaths = normalizeScopePaths(value.excluded_paths, 'scope.excluded_paths');
	if (vaultMode !== 'selected' && selectedPaths.length) throw new ObsidianSyncError('scope.selected_paths requires selected mode', 400, 'invalid_scope');
	return { managedFolder: normalizeVaultPath(connection.streamient_folder || 'Streamient'), vaultMode, selectedPaths, excludedPaths };
}

function matchesScopePath(filePath, entry) {
	return filePath === entry.path || entry.kind === 'folder' && filePath.startsWith(`${entry.path}/`);
}

function scopePathFilter(entry) {
	if (entry.kind === 'file') return { path: entry.path };
	const escaped = entry.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return { path: { $regex: new RegExp(`^${escaped}(?:/|$)`) } };
}

function scopeMongoFilter(scope) {
	if (!scope) return {};
	const excluded = scope.excludedPaths.length ? { $nor: scope.excludedPaths.map(scopePathFilter) } : null;
	if (scope.vaultMode === 'all') return excluded || {};
	const included = { $or: [{ path: { $regex: new RegExp(`^${scope.managedFolder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`) } }, ...scope.selectedPaths.map(scopePathFilter)] };
	return excluded ? { $and: [included, excluded] } : included;
}

function pathInSyncScope(filePath, scope) {
	if (!scope) return true;
	if (scope.excludedPaths.some((entry) => matchesScopePath(filePath, entry))) return false;
	if (filePath === scope.managedFolder || filePath.startsWith(`${scope.managedFolder}/`)) return true;
	if (scope.vaultMode === 'all') return true;
	return scope.vaultMode === 'selected' && scope.selectedPaths.some((entry) => matchesScopePath(filePath, entry));
}

function summarizeActions(actions) {
	const counts = { upload: 0, download: 0, trash: 0, noop: 0, ignore: 0 };
	const bytes = { upload: 0, download: 0 };
	for (const action of actions) {
		if (Object.hasOwn(counts, action.action)) counts[action.action]++;
		if (action.action === 'upload' || action.action === 'download') bytes[action.action] += Number(action.size || 0);
	}
	return { total: actions.length, counts, bytes };
}

export function vaultFileKind(value) {
	const extension = path.posix.extname(String(value || '')).slice(1).toLowerCase();
	if (extension === 'md') return 'markdown';
	if (extension === 'canvas') return 'canvas';
	if (extension === 'base') return 'base';
	if (IMAGE_EXTENSIONS.has(extension)) return 'image';
	if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
	if (VIDEO_EXTENSIONS.has(extension)) return 'video';
	if (DOCUMENT_EXTENSIONS.has(extension)) return 'document';
	return 'other';
}

function publicConnection(connection) {
	return {
		id: String(connection._id),
		project_id: String(connection.project),
		name: connection.name,
		streamient_folder: connection.streamient_folder,
		folder_relocation: connection.folder_relocation?.to ? { from: connection.folder_relocation.from, to: connection.folder_relocation.to, started_at: connection.folder_relocation.started_at } : null,
		enabled: connection.enabled,
		sequence: connection.sequence || 0,
		devices: connection.devices || [],
		last_synced_at: connection.last_synced_at,
		last_sync_status: connection.last_sync_status,
		last_sync_error: connection.last_sync_error,
		sync_requested_at: connection.sync_requested_at,
		storage_bytes: connection.storage_bytes || 0,
		conflict_count: connection.conflict_count || 0,
	};
}

function publicFile(file) {
	return {
		id: String(file._id),
		path: file.path,
		kind: file.kind,
		mime_type: file.mime_type,
		size: file.size,
		sha256: file.sha256,
		revision: file.revision,
		modified_at: file.modified_at,
		in_trash: file.in_trash,
		note_id: file.note ? String(file.note) : null,
		memory_id: file.memory ? String(file.memory) : null,
		url_id: file.url ? String(file.url) : null,
	};
}

function publicChange(change) {
	return {
		connection_id: String(change.connection),
		sequence: change.sequence,
		file_id: String(change.file),
		operation: change.operation,
		path: change.path,
		previous_path: change.previous_path || null,
		revision: change.revision,
		sha256: change.sha256,
		modified_at: change.modified_at,
		source: change.source,
		device_id: change.device_id || null,
		conflict: change.conflict,
		conflict_reason: change.conflict_reason || null,
		losing_revision_id: change.losing_revision ? String(change.losing_revision) : null,
		revision_download_url: change.losing_revision ? `/api/v1/obsidian/revisions/${change.losing_revision}/content` : null,
		download_url: ['create', 'update', 'restore'].includes(change.operation) ? `/api/v1/obsidian/files/${change.file}/content` : null,
	};
}

function normalizeTags(value) {
	const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
	return [...new Set(source.map((tag) => String(tag || '').trim().replace(/^#/, '').slice(0, 200)).filter(Boolean))].slice(0, 50);
}

function parsedMarkdown(raw, filePath) {
	const parsed = parseFrontmatter(raw);
	const requestedType = String(parsed.data.streamient_type || '').trim().toLowerCase();
	const type = requestedType === 'memory' || requestedType === 'url' ? requestedType : 'note';
	const savedUrl = type === 'url' ? String(parsed.data.url || '').trim() : '';
	if (type === 'url') {
		let protocol = '';
		try {
			protocol = new URL(savedUrl).protocol;
		} catch {
			throw new ObsidianSyncError('URL Markdown requires a valid url field', 400, 'invalid_url_markdown');
		}
		if (!['http:', 'https:'].includes(protocol)) throw new ObsidianSyncError('URL Markdown requires an HTTP or HTTPS url field', 400, 'invalid_url_markdown');
	}
	return {
		type,
		title: String(parsed.data.title || path.posix.basename(filePath, '.md') || 'Untitled').trim().slice(0, 300),
		tags: normalizeTags(parsed.data.tags),
		body: parsed.content,
		url: savedUrl,
		frontmatter: parsed.data,
	};
}

function exportFilePath(connection, type, title) {
	const folder = type === 'memory' ? `${connection.streamient_folder}/Memories` : type === 'url' ? `${connection.streamient_folder}/URLs` : connection.streamient_folder;
	const name = String(title || 'Untitled').replace(/[<>:"/\\|?*]/g, '_').trim().replace(/^[.~]/, '_$&').slice(0, 100) || 'Untitled';
	const filePath = normalizeVaultPath(`${folder}/${name}.md`);
	if (isExcludedVaultPath(filePath)) throw new ObsidianSyncError('Choose a project folder outside excluded vault paths.', 400, 'path_excluded');
	return filePath;
}

// Replace only owned YAML values. Keep custom fields, aliases, comments and the original body verbatim.
function updateFrontmatter(raw, parsed, fields, body) {
	const newline = raw.includes('\r\n') ? '\r\n' : '\n';
	let header = (parsed.matter || '').replace(/^\r?\n/, '').replace(/\r$/, '');
	const document = parseDocument(header);
	const changes = [];
	for (const [key, value] of Object.entries(fields)) {
		if (isDeepStrictEqual(parsed.data[key], value)) continue;
		const node = document.get(key, true);
		let text = typeof value === 'string' && !value.includes('\n') ? stringify(value, { compat: 'yaml-1.1', lineWidth: 0 }).trimEnd() : JSON.stringify(value);
		if (!node) {
			header += (header ? newline : '') + key + ': ' + text;
			continue;
		}
		const [start, end] = node.range;
		const original = header.slice(start, end);
		// Inline comments follow the value range. Block lists can also contain comments inside it.
		for (const token of new Lexer().lex(original)) if (token.startsWith('#')) text += newline + token;
		if (original.endsWith('\n')) text += newline;
		if (header[start - 1] === ':' || header[start - 1] === '\n') text = ' ' + text;
		changes.push({ start, end, text });
	}
	for (const { start, end, text } of changes.sort((a, b) => b.start - a.start)) header = header.slice(0, start) + text + header.slice(end);
	const result = ['---', header, '---', body].join(newline);
	const check = parseFrontmatter(result);
	if (check.content !== body || !isDeepStrictEqual(check.data, { ...parsed.data, ...fields })) throw new ObsidianSyncError('Cannot safely update this Markdown frontmatter.', 409, 'frontmatter_conflict');
	return result;
}

function itemMarkdown(type, item, existingRaw = '') {
	if (existingRaw) {
		const parsed = parseFrontmatter(existingRaw);
		const fields = { title: item.title, tags: item.tags || [], streamient_type: type };
		if (type === 'url') fields.url = item.url;
		const edited = type === 'memory' ? item.content || '' : type === 'url' ? item.description || '' : parsed.content;
		return updateFrontmatter(existingRaw, parsed, fields, edited === parsed.content.trim() ? parsed.content : edited);
	}
	// Markdown accepts HTML blocks. Turndown otherwise removes the table and its cell boundaries.
	const body = type === 'memory' ? item.content || '' : type === 'url' ? item.description || '' : /<table\b/i.test(item.content) ? sanitizeNoteHtml(item.content) : noteMarkdownBody(item);
	const frontmatter = { title: item.title, streamient_type: type };
	if (type === 'url') frontmatter.url = item.url;
	if (item.tags?.length) frontmatter.tags = item.tags;
	return matter.stringify({ content: body, data: {} }, frontmatter);
}

function renderCanonicalMarkdown(body) {
	return sanitizeNoteHtml(marked.parse(body || ''));
}

function sanitizeNoteHtml(html) {
	return sanitizeHtml(html, {
		allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img'],
		allowedAttributes: { ...sanitizeHtml.defaults.allowedAttributes, a: ['href', 'name', 'target', 'rel'], img: ['src', 'alt', 'title'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'] },
		allowedSchemes: ['http', 'https', 'mailto'],
		allowProtocolRelative: false,
	});
}

function normalizedModifiedAt(value, now = new Date()) {
	const parsed = new Date(value || now);
	if (Number.isNaN(parsed.getTime()) || Math.abs(parsed.getTime() - now.getTime()) > OBSIDIAN_CONFLICT_CLOCK_SKEW_MS) return now;
	return parsed;
}

async function connectionForWrite(hostId, connectionId) {
	const connection = await queryForSave(ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }));
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	if (!connection.enabled) throw new ObsidianSyncError('Obsidian connection is disabled', 409, 'connection_disabled');
	await requireActiveProject(hostId, connection.project);
	return connection;
}

async function acquireManifestLock(connectionId) {
	return getMongoCoordinator().acquireLock(`obsidian-manifest:${connectionId}`, { ttlMs: 600000 });
}

async function releaseManifestLock(lock) {
	await getMongoCoordinator().releaseLock(lock);
}

async function nextSequence(connection, session) {
	const updated = await ObsidianConnection.findOneAndUpdate(
		{ _id: connection._id, host_id: connection.host_id },
		{ $inc: { sequence: 1 } },
		{ returnDocument: 'after', session },
	);
	if (!updated) throw new ObsidianSyncError('Obsidian connection disappeared', 404, 'connection_not_found');
	// Device and folder saves must never write our snapshot over concurrent counter increments.
	connection.sequence = updated.sequence;
	connection.unmarkModified?.('sequence');
	return updated.sequence;
}

async function preserveRevision(file, reason, session) {
	if (!file?.revision || (!file.blob && !file.sha256)) return null;
	const payload = {
		connection: file.connection,
		file: file._id,
		host_id: file.host_id,
		path: file.path,
		revision: file.revision,
		sha256: file.sha256,
		blob: file.blob || null,
		modified_at: file.modified_at,
		source: file.last_source,
		reason,
		expires_at: new Date(Date.now() + OBSIDIAN_REVISION_RETENTION_MS),
	};
	return session ? (await ObsidianRevision.create([payload], { session }))[0] : ObsidianRevision.create(payload);
}

const MARKDOWN_PROJECTIONS = [
	{ type: 'note', field: 'note', Model: Note },
	{ type: 'memory', field: 'memory', Model: Memory },
	{ type: 'url', field: 'url', Model: Url },
];

function markdownProjection(type) {
	return MARKDOWN_PROJECTIONS.find((projection) => projection.type === type);
}

async function removeOtherMarkdownProjections(file, retainedType, session) {
	for (const projection of MARKDOWN_PROJECTIONS) {
		if (projection.type === retainedType || !file[projection.field]) continue;
		const removed = await projection.Model.findOneAndDelete({ _id: file[projection.field], host_id: file.host_id, project: file.project, 'obsidian_source.file_id': file._id, 'obsidian_source.export_pending': { $exists: false } }, session ? { session } : undefined);
		if (!removed) throw new ObsidianSyncError('The linked record changed or has an export pending. Synchronize again.', 409, 'projection_changed');
		// The same vault file now owns the replacement projection. Only clean the old graph and index.
		const type = projection.type === 'memory' ? 'memories' : 'notes';
		await TrashCleanup.create([{ type, host_id: file.host_id, source_id: removed._id }], { session });
		bufferedEmit(file.host_id, `${projection.type}:deleted`, { _id: file[projection.field] });
		file[projection.field] = null;
	}
}

export function validateMarkdownUpdate(data) {
	if (['title', 'tags', 'project', 'content', 'text_content', 'source'].some((key) => data[key] !== undefined)) {
		throw new ObsidianSyncError('Send markdown_content alone. Edit the title and tags in its frontmatter.', 400, 'mixed_markdown_update');
	}
}

function staleRecord() {
	return new ObsidianSyncError('Record changed. Read it again before editing.', 409, 'stale_record');
}

async function updateLinkedProjection(file, projection, data, session, expectedUpdatedAt) {
	const filter = { _id: file[projection.field], host_id: file.host_id, project: file.project, 'obsidian_source.file_id': file._id, 'obsidian_source.export_pending': { $exists: false } };
	const options = { returnDocument: 'after', timestamps: false, session };
	const record = await projection.Model.findOneAndUpdate(filter, { $inc: { __v: 0 } }, options);
	if (!record) throw new ObsidianSyncError('The linked record changed or has an export pending. Synchronize again.', 409, 'projection_changed');
	if (data.url && new URL(record.url).href !== new URL(data.url).href) throw new ObsidianSyncError('Save the new address as a separate URL.', 409, 'url_address_change');
	if (expectedUpdatedAt && (record.in_trash || record.updatedAt.getTime() !== Date.parse(expectedUpdatedAt))) throw staleRecord();
	// Device clocks arbitrate file conflicts. Record versions must advance even for backdated uploads.
	data.updatedAt = new Date(Math.max(Date.now(), record.updatedAt.getTime() + 1));
	const updated = await projection.Model.findOneAndUpdate({ ...filter, updatedAt: record.updatedAt }, { $set: data }, options);
	if (!updated) throw new ObsidianSyncError('The linked record changed or has an export pending. Synchronize again.', 409, 'projection_changed');
	return updated;
}

async function projectMarkdownFile(file, raw, ownerId, session, expectedUpdatedAt, returnRecord) {
	if (file.projection_detached) return null;
	const parsed = parsedMarkdown(raw, file.path);
	const currentProjectionType = file.url ? 'url' : file.memory ? 'memory' : file.note ? 'note' : '';
	if ((returnRecord || expectedUpdatedAt) && currentProjectionType !== parsed.type) throw staleRecord();
	const changesUrlBoundary = Boolean(currentProjectionType) && (currentProjectionType === 'url') !== (parsed.type === 'url');
	if (changesUrlBoundary) throw new ObsidianSyncError('Create a separate file instead of changing a saved URL record type', 409, 'url_type_change');
	await removeOtherMarkdownProjections(file, parsed.type, session);
	const projection = markdownProjection(parsed.type);
	const data = {
		title: parsed.title,
		tags: parsed.tags,
		project: file.project,
		host_id: file.host_id,
		is_indexed: false,
		in_trash: file.in_trash,
		trashed_at: file.in_trash ? file.trashed_at || new Date() : null,
		obsidian_source: { connection_id: file.connection, file_id: file._id },
		updatedAt: new Date(),
	};
	if (parsed.type === 'url') Object.assign(data, { url: parsed.url, normalized_url: normalizeUrl(parsed.url), description: parsed.body.trim() });
	else if (parsed.type === 'memory') data.content = parsed.body.trim();
	else {
		data.content = renderCanonicalMarkdown(parsed.body);
		data.text_content = striptags(data.content, [], ' ').replace(/\s+/g, ' ').trim();
	}
	let record = null;
	let created = false;
	if (file[projection.field]) {
		record = await updateLinkedProjection(file, projection, data, session, expectedUpdatedAt);
	} else {
		data.owner = ownerId;
		record = session ? (await projection.Model.create([data], { session }))[0] : await projection.Model.create(data);
		file[projection.field] = record._id;
		created = true;
	}
	bufferedEmit(file.host_id, `${parsed.type}:${created ? 'created' : 'updated'}`, record);
	return record;
}

function canvasText(raw) {
	try {
		const data = JSON.parse(raw);
		return (data.nodes || []).flatMap((node) => [node.text, node.file, node.url]).filter(Boolean).join('\n');
	} catch {
		return raw;
	}
}

function attachmentText(file, filePath = file.path) {
	return `${path.posix.basename(filePath)}\n${filePath}\n${file.mime_type}`;
}

async function extractFileText(file, blob, signal) {
	signal?.throwIfAborted();
	const name = path.posix.basename(file.path);
	if (file.kind === 'canvas') return canvasText((await readBlobBuffer(blob, file.host_id)).toString('utf8'));
	if (file.kind === 'base') return (await readBlobBuffer(blob, file.host_id)).toString('utf8');
	if (file.kind !== 'document') return attachmentText(file);
	const materialized = await materializeBlob(blob, file.host_id);
	try {
		const detected = await detectFileType(materialized.filePath, name);
		const extracted = await extractText(materialized.filePath, detected.mimeType || file.mime_type, name, { signal });
		return extracted.text || `${name}\n${file.path}`;
	} catch (err) {
		signal?.throwIfAborted();
		log.info({ err, file_id: file._id, path: file.path }, 'Obsidian attachment text extraction skipped');
		return attachmentText(file);
	} finally {
		await materialized.cleanup();
	}
}

async function updateProjection(file, ownerId, session, options) {
	if (file.projection_detached) return;
	if (file.in_trash) {
		file.extraction_status = 'not_needed';
		file.extraction_error = '';
		for (const projection of MARKDOWN_PROJECTIONS) {
			if (!file[projection.field]) continue;
			await updateLinkedProjection(file, projection, { in_trash: true, trashed_at: file.trashed_at || new Date(), is_indexed: false }, session);
			await removeLinksForItem(file.host_id, file[projection.field], session);
			bufferedEmit(file.host_id, `${projection.type}:deleted`, { _id: file[projection.field] });
		}
		file.is_indexed = file.kind === 'markdown';
		return;
	}
	const blob = file.blob ? await ObsidianBlob.findOneAndUpdate({ _id: file.blob, host_id: file.host_id }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false, ...(session ? { session } : {}) }) : null;
	if (!blob) return;
	if (file.kind === 'markdown') {
		const raw = (await readBlobBuffer(blob, file.host_id)).toString('utf8');
		const record = await projectMarkdownFile(file, raw, ownerId, session, options.expectedUpdatedAt, options.returnRecord);
		file.text_content = '';
		file.extraction_status = 'not_needed';
		file.extraction_error = '';
		file.is_indexed = true;
		return record;
	}
	const pending = EXTRACTABLE_KINDS.has(file.kind);
	file.text_content = attachmentText(file);
	file.extraction_status = pending ? 'pending' : 'complete';
	file.extraction_error = '';
	file.is_indexed = pending;
}

function extractionFilter(file) {
	return { _id: file._id, host_id: file.host_id, revision: file.revision, blob: file.blob, in_trash: false };
}

function extractionError(file, err, session, retry = false) {
	const filter = { ...extractionFilter(file), extraction_status: file.extraction_status };
	const state = { extraction_status: retry ? file.extraction_status : 'failed', extraction_error: String(err?.message || err).slice(0, 1000), is_indexed: false };
	return ObsidianFile.updateOne(filter, { $set: state }, { session });
}

async function enqueueExtraction(file, recover = false) {
	if (!recover && file.extraction_status !== 'pending') return;
	const dedupKey = `${file._id}:${file.revision}`;
	try {
		if (recover) {
			const job = await MongoQueue.getJob(dedupKey, { queue: OBSIDIAN_EXTRACTION_QUEUE });
			if (job?.status === 'processing' || job?.status === 'pending') return;
			if (job?.status === 'failed') return extractionError(file, job.error || 'Extraction interrupted');
		}
		await MongoQueue.add(OBSIDIAN_EXTRACTION_QUEUE, { file_id: String(file._id), host_id: file.host_id, revision: file.revision }, { dedupKey, maxAttempts: 3, requeueCompleted: recover });
	} catch (err) {
		if (err.code === 'account_unavailable') return;
		log.error({ err, file_id: file._id }, 'Obsidian file extraction queue failed');
		// Keep the committed revision recoverable even when the queue is unavailable.
		await extractionError(file, err, undefined, true).catch((error) => log.error({ error, file_id: file._id }, 'Obsidian extraction status update failed'));
	}
}

export async function recoverObsidianExtractions() {
	const files = ObsidianFile.find({ extraction_status: { $in: ['pending', 'processing'] }, in_trash: false, blob: { $ne: null } }).select('host_id revision blob extraction_status').lean().cursor();
	for await (const file of files) await enqueueExtraction(file, true);
}

// Allocate the connection sequence and insert the change in one write-only transaction so a
// poller can never advance past an allocated-but-uninserted sequence.
async function recordChange(connection, file, operation, options = {}, session) {
	const insert = async (writeSession) => {
		const sequence = await nextSequence(connection, writeSession);
		const payload = {
			connection: connection._id,
			file: file._id,
			host_id: connection.host_id,
			sequence,
			operation,
			path: file.path,
			previous_path: options.previousPath || '',
			revision: file.revision,
			sha256: file.sha256,
			modified_at: file.modified_at,
			source: options.source || file.last_source,
			device_id: options.deviceId || file.last_device_id || '',
			operation_id: options.operationId || crypto.randomUUID(),
			accepted: options.accepted ?? true,
			conflict: Boolean(options.conflict),
			conflict_reason: options.conflictReason || '',
			losing_revision: options.losingRevision || null,
		};
		return writeSession ? (await ObsidianChange.create([payload], { session: writeSession }))[0] : ObsidianChange.create(payload);
	};
	if (session) return insert(session);
	return mongoose.connection.transaction((writeSession) => insert(writeSession));
}

function fileDelta(file) {
	const fields = ['path', 'kind', 'mime_type', 'size', 'sha256', 'blob', 'revision', 'modified_at', 'last_source', 'last_device_id', 'note', 'memory', 'url', 'projection_detached', 'text_content', 'is_indexed', 'extraction_status', 'extraction_error', 'in_trash', 'trashed_at'];
	const delta = {};
	for (const field of fields) {
		const value = file[field];
		if (value !== undefined) delta[field] = value;
	}
	return delta;
}

async function commitFile(connection, file, operation, options, { session } = {}) {
	if (options.path && vaultFileKind(options.path) !== 'markdown' && MARKDOWN_PROJECTIONS.some(({ field }) => file[field])) throw new ObsidianSyncError('Keep the .md extension on a linked record or create a separate file.', 409, 'markdown_type_change');
	if (options.returnRecord && (file.projection_detached || file.in_trash || String(file[options.itemType]) !== String(options.itemId))) throw staleRecord();
	if (operation === 'restore' && !file.blob && !options.blob) throw new ObsidianSyncError('The retained file expired. Upload its contents to restore it.', 409, 'upload_required');
	const baseRevision = file.revision;
	const previousSize = file.size || 0;
	const previousBlob = file.blob || null;
	const previousRevision = file.revision ? await preserveRevision(file, options.revisionReason || 'File updated', session) : null;
	if (options.path) file.path = options.path;
	if (options.blob) {
		file.blob = options.blob._id;
		file.sha256 = options.blob.sha256;
		file.size = options.blob.total_bytes;
		file.mime_type = options.blob.mime_type || file.mime_type;
	}
	file.kind = vaultFileKind(file.path);
	file.revision = (file.revision || 0) + 1;
	file.modified_at = options.modifiedAt;
	file.last_source = options.source;
	file.last_device_id = options.deviceId || '';
	if (operation === 'trash') {
		file.in_trash = true;
		file.trashed_at = options.modifiedAt;
	} else if (operation === 'restore' || operation === 'create' || operation === 'update') {
		file.in_trash = false;
		file.trashed_at = null;
	}
	file.is_indexed = false;
	let record;
	if (options.updateRecord === false && file.kind === 'markdown') {
		file.text_content = '';
		file.extraction_status = 'not_needed';
		file.extraction_error = '';
		file.is_indexed = true;
	} else record = await updateProjection(file, connection.owner, session, options);
	if (options.returnRecord && !record) throw staleRecord();

	// Acknowledge this exact export in the file transaction. A newer edit owns its own token.
	if (options.exportToken) {
		const { Model } = markdownProjection(options.itemType);
		const acknowledged = await Model.updateOne(
			{ _id: options.itemId, host_id: connection.host_id, project: connection.project, 'obsidian_source.file_id': file._id, 'obsidian_source.export_pending': options.exportToken },
			{ $unset: { 'obsidian_source.export_pending': '' } },
			{ timestamps: false, session },
		);
		if (!acknowledged.matchedCount) throw staleRecord();
	}

	// Retention can release the blob without publishing a file change. Fence both values
	// so a stale writer cannot restore the old bytes without charging storage again.
	if (file.isNew) {
		await file.save(session ? { session } : undefined);
	} else {
		const published = await ObsidianFile.findOneAndUpdate(
			{ _id: file._id, connection: connection._id, host_id: connection.host_id, revision: baseRevision, blob: previousBlob },
			{ $set: fileDelta(file) },
			{ returnDocument: 'after', timestamps: false, session },
		);
		if (!published) throw new ObsidianFileRevisionLostError(file._id, baseRevision);
		Object.assign(file, published.toObject ? published.toObject() : published);
	}

	const storageDelta = (file.size || 0) - previousSize;
	const updates = { $set: { last_synced_at: new Date(), last_sync_status: 'success', last_sync_error: '', sync_requested_at: null } };
	const filter = { _id: connection._id, host_id: connection.host_id };
	if (storageDelta > 0 && config.obsidian.maxVaultBytes) filter.storage_bytes = { $lte: config.obsidian.maxVaultBytes - storageDelta };
	if (storageDelta) updates.$inc = { storage_bytes: storageDelta };
	if (options.conflict && options.countConflict) updates.$inc = { ...updates.$inc, conflict_count: 1 };
	const charged = await ObsidianConnection.updateOne(filter, updates, { session });
	if (charged.matchedCount === 0) {
		if (filter.storage_bytes) throw new ObsidianSyncError('Vault exceeds the configured Streamient storage limit', 413, 'vault_too_large');
		throw new ObsidianSyncError('Obsidian connection disappeared', 404, 'connection_not_found');
	}
	const change = await recordChange(connection, file, operation, { ...options, losingRevision: options.conflict ? previousRevision?._id : null }, session);
	bufferedEmit(connection.host_id, 'obsidian:file-changed', publicChange(change));
	bufferedEmit(connection.host_id, 'counts:refresh', { project: String(connection.project) });
	return { file, change, storageDelta, record };
}

// Default transaction opener for a bare publication. Callers holding a project write lease
// pass gate.publish instead so the lease fence and the file/change write share one transaction.
const plainTransaction = (callback) => mongoose.connection.transaction(callback);

export async function purgeVaultFile({ type, host_id, source_id, file_id, connection_id, trashed_at }) {
	const field = type === 'memories' ? 'memory' : type.slice(0, -1);
	const filter = { _id: file_id, host_id, [field]: source_id, in_trash: { $ne: true }, projection_detached: { $ne: true } };
	if (connection_id) filter.connection = connection_id;
	const file = await queryForSave(ObsidianFile.findOneAndUpdate(filter, { $inc: { revision: 0 } }, { timestamps: false, returnDocument: 'after' }));
	if (!file) return;
	const connection = await ObsidianConnection.findOne({ _id: file.connection, host_id, project: file.project }).lean();
	if (!connection) throw new ObsidianSyncError('The original vault connection is unavailable', 409, 'connection_not_found');
	file.projection_detached = true;
	await withProjectGate(connection, (publish) => commitFileAtomic(connection, file, 'trash', {
		purge: true, modifiedAt: trashed_at || new Date(), source: 'streamient', updateRecord: false,
		operationId: `streamient:${field}:${source_id}:${file_id}:purge:${file.revision + 1}`,
	}, publish));
}

// Acquire leases outside the transaction. A move passes the source publisher to fence both projects in one session.
async function withProjectGate(connection, persist, withOwnership = plainTransaction) {
	const gate = await acquireProjectWrite(connection.host_id, connection.project, { withOwnership });
	try {
		return await persist(gate.publish);
	} finally {
		await gate.release();
	}
}

// Restore the source snapshot for every transaction retry. Resolve the destination
// again in that transaction, so a failed rename cannot displace another file.
async function publishFile(connection, file, operation, options, publish) {
	const original = { note: null, memory: null, url: null, ...fileDelta(file) };
	const wasNew = file.isNew;
	const { result, buffer, displaced } = await publish(async (session) => {
		Object.assign(file, original);
		file.isNew = wasNew;
		const buffer = [];
		return emitBuffer.run(buffer, async () => {
			const attempt = { ...options };
			if (options.move) {
				// Both changes share this attempt's transaction and event buffer. Retry from the original file.
				const { connection: source, file: originalFile, operationId } = options.move;
				await commitFile(source, { ...originalFile, projection_detached: true }, 'trash', { source: 'streamient', modifiedAt: options.modifiedAt, updateRecord: false, operationId }, { session });
			}
			const displaced = operation === 'rename' ? await resolveRenamePath(connection, file, attempt, session) : null;
			const result = await commitFile(connection, file, operation, attempt, { session });
			return { result, buffer, displaced };
		});
	});
	if (operation === 'trash' && options.updateRecord !== false && file.kind === 'markdown') invalidateGraphCache(file.host_id).catch(() => {});
	for (const entry of buffer) emitToTenant(entry.hostId, entry.event, entry.payload);
	connection.storage_bytes = Math.max(0, Number(connection.storage_bytes || 0) + result.storageDelta);
	connection.unmarkModified?.('storage_bytes');
	if (displaced) await enqueueExtraction(displaced);
	await enqueueExtraction(file);
	return result;
}

async function commitFileAtomic(connection, file, operation, options, publish = plainTransaction) {
	let attempt = 0;
	while (true) {
		try {
			return await publishFile(connection, file, operation, options, publish);
		} catch (err) {
			// Purges and moves must recheck the source binding and bytes on retry.
			if (options.purge || options.move || !(err instanceof ObsidianFileRevisionLostError)) throw err;
			if (options.source === 'streamient' && options.updateRecord === false) throw staleRecord();
			const reloaded = await ObsidianFile.findOneAndUpdate({ _id: file._id, host_id: connection.host_id }, { $inc: { revision: 0 } }, { timestamps: false, returnDocument: 'after' });
			if (!reloaded) throw new ObsidianSyncError('Synchronized file not found', 404, 'file_not_found');
			Object.assign(file, reloaded.toObject ? reloaded.toObject() : reloaded);
			if (++attempt > 5) throw new ObsidianSyncError('Too many concurrent Obsidian file updates', 409, 'sync_contention');
		}
	}
}

async function findFileForMutation(connection, mutation) {
	if (mutation.file_id) return queryForSave(ObsidianFile.findOne({ _id: mutation.file_id, connection: connection._id, host_id: connection.host_id }));
	if (!mutation.path) return null;
	return queryForSave(ObsidianFile.findOne({ connection: connection._id, host_id: connection.host_id, path: normalizeVaultPath(mutation.path) }));
}

async function uploadBlobForMutation(connection, userId, uploadId) {
	if (!uploadId) throw new ObsidianSyncError('Completed upload required', 400, 'upload_required');
	const upload = await ObsidianUpload.findOne({ _id: uploadId, user: userId, host_id: connection.host_id, connection: connection._id, state: 'complete' }).lean();
	if (!upload?.blob) throw new ObsidianSyncError('Completed upload not found', 404, 'upload_not_found');
	const blob = await ObsidianBlob.findOne({ _id: upload.blob, host_id: connection.host_id });
	if (!blob) throw new ObsidianSyncError('Uploaded blob not found', 404, 'blob_not_found');
	const value = blob.toObject ? blob.toObject() : blob;
	return { ...value, mime_type: upload.mime_type || value.mime_type };
}

function conflictPath(value, source) {
	const extension = path.posix.extname(value);
	const stem = extension ? value.slice(0, -extension.length) : value;
	const suffix = new Date().toISOString().replace(/[:.]/g, '-');
	return `${stem} (${source} conflict ${suffix})${extension}`;
}

async function resolveRenamePath(connection, file, options, session) {
	const collision = await ObsidianFile.findOneAndUpdate(
		{ connection: connection._id, host_id: connection.host_id, path: options.path, _id: { $ne: file._id } },
		{ $inc: { revision: 0 } },
		{ returnDocument: 'after', timestamps: false, session },
	);
	if (!collision) return null;
	options.conflict = true;
	options.conflictReason = 'Another file claimed the requested path';
	if (options.modifiedAt.getTime() <= new Date(collision.modified_at).getTime()) {
		options.path = conflictPath(options.path, options.source);
		return null;
	}
	await commitFile(connection, collision, 'rename', {
		path: conflictPath(options.path, collision.last_source),
		modifiedAt: options.modifiedAt,
		source: options.source,
		deviceId: options.deviceId,
		operationId: `${options.operationId}:collision`,
		previousPath: collision.path,
		revisionReason: 'Rename path collision',
		conflict: true,
		conflictReason: 'Another file claimed this path',
	}, { session });
	return collision;
}

async function recordLosingConflict(connection, file, options, session) {
	const { path, blob, modifiedAt, source, deviceId, operationId } = options;
	const incoming = { _id: file._id, revision: file.revision, connection: connection._id, host_id: connection.host_id, path, sha256: blob?.sha256, blob: blob?._id, modified_at: modifiedAt, last_source: source };
	const losingRevision = blob ? await preserveRevision(incoming, 'Lost newest-wins conflict', session) : null;
	await ObsidianConnection.updateOne({ _id: connection._id, host_id: connection.host_id }, { $inc: { conflict_count: 1 } }, { session });
	const change = await recordChange(connection, file, file.in_trash ? 'trash' : 'update', {
		source,
		deviceId,
		operationId,
		accepted: false,
		previousPath: path !== file.path ? path : '',
		conflict: true,
		conflictReason: file.projection_detached ? 'The linked record moved to another project' : 'Current file is newer',
		losingRevision: losingRevision?._id || null,
	}, session);
	return { accepted: false, conflict: true, file: publicFile(file), change: publicChange(change) };
}

async function replayMutation(connection, operationId) {
	const previous = await ObsidianChange.findOne({ connection: connection._id, host_id: connection.host_id, operation_id: operationId }).lean();
	if (!previous) return null;
	const existingFile = await ObsidianFile.findOne({ _id: previous.file, host_id: connection.host_id, connection: connection._id }).lean();
	if (!existingFile) throw new ObsidianSyncError('Synchronized file not found', 404, 'file_not_found');
	return { accepted: previous.accepted ?? (!previous.conflict || previous.operation === 'rename' || previous.conflict_reason === 'Incoming file is newer'), duplicate: true, conflict: previous.conflict, file: publicFile(existingFile), change: publicChange(previous) };
}

async function applyMutation(connection, userId, mutation, source = 'obsidian', publish = plainTransaction) {
	const operationId = String(mutation.operation_id || '').trim();
	if (!operationId || operationId.length > 200) throw new ObsidianSyncError('operation_id is required', 400, 'operation_id_required');
	const previous = await replayMutation(connection, operationId);
	if (previous) return previous;
	const operation = String(mutation.operation || 'update');
	if (!['create', 'update', 'rename', 'trash', 'restore'].includes(operation)) throw new ObsidianSyncError('Unsupported sync operation', 400, 'invalid_operation');
	const deviceId = String(mutation.device_id || '').slice(0, 200);
	const modifiedAt = normalizedModifiedAt(mutation.modified_at);
	let file = await findFileForMutation(connection, mutation);
	if (!file && !['create', 'update'].includes(operation)) throw new ObsidianSyncError('Synchronized file not found', 404, 'file_not_found');
	let requestedPath = mutation.path ? normalizeVaultPath(mutation.path) : file?.path;
	if (!requestedPath || isExcludedVaultPath(requestedPath)) throw new ObsidianSyncError('File path is excluded from synchronization', 400, 'path_excluded');
	let blob = null;
	if (['create', 'update', 'restore'].includes(operation) && mutation.upload_id) blob = await uploadBlobForMutation(connection, userId, mutation.upload_id);
	if (['create', 'update'].includes(operation) && !blob) throw new ObsidianSyncError('File content upload required', 400, 'upload_required');
	if (!file) {
		file = new ObsidianFile({
			connection: connection._id,
			project: connection.project,
			host_id: connection.host_id,
			path: requestedPath,
			kind: vaultFileKind(requestedPath),
			mime_type: blob.mime_type,
			size: 0,
			revision: 0,
			modified_at: modifiedAt,
			last_source: source,
		});
	}
	const baseRevision = Number(mutation.base_revision || 0);
	let attempt = 0;
	while (true) {
		const conflict = file.revision > 0 && baseRevision !== file.revision;
		const lost = file.projection_detached || (conflict && modifiedAt.getTime() <= new Date(file.modified_at).getTime());
		const commitOptions = {
			path: requestedPath,
			blob,
			modifiedAt,
			source,
			deviceId,
			operationId,
			previousPath: operation === 'rename' ? file.path : '',
			revisionReason: conflict ? 'Won newest-wins conflict' : 'File updated',
			conflict,
			countConflict: true,
			conflictReason: conflict ? 'Incoming file is newer' : '',
		};
		const cursor = connection.sequence;
		try {
			if (lost) return await publish((session) => recordLosingConflict(connection, file, commitOptions, session));
			const result = await publishFile(connection, file, operation === 'create' && file.revision ? 'update' : operation, commitOptions, publish);
			return { accepted: true, conflict: Boolean(result.change.conflict), file: publicFile(result.file), change: publicChange(result.change) };
		} catch (err) {
			if (err.code === 11000 || err.code === 'projection_changed' || err instanceof ObsidianFileRevisionLostError) {
				// A duplicate create may hit the path index before the operation index.
				const replay = await replayMutation(connection, operationId);
				if (replay) {
					connection.sequence = Math.max(cursor || 0, replay.change.sequence);
					connection.unmarkModified?.('sequence');
					return replay;
				}
			}
			if (!(err instanceof ObsidianFileRevisionLostError)) throw err;
			// A concurrent writer committed this file; reload and re-arbitrate newest-wins.
			const reloaded = await findFileForMutation(connection, { file_id: file._id });
			if (!reloaded) throw new ObsidianSyncError('Synchronized file not found', 404, 'file_not_found');
			file = reloaded;
			requestedPath = mutation.path ? normalizeVaultPath(mutation.path) : file.path;
			if (++attempt > 5) throw new ObsidianSyncError('Too many concurrent Obsidian file updates', 409, 'sync_contention');
		}
	}
}

async function exportProjectItem(connection, type, item, options = {}, publish = plainTransaction) {
	const filePath = exportFilePath(connection, type, item.title);
	const { Model } = markdownProjection(type);
	const raw = typeof options.markdown === 'string' ? options.markdown : itemMarkdown(type, item, options.existingRaw);
	const blob = await storeBuffer(connection.host_id, Buffer.from(raw), 'text/markdown');
	const modifiedAt = item.updatedAt || new Date();
	const scope = { project: connection.project, host_id: connection.host_id };
	for (let suffix = 1; ; suffix++) {
		const path = suffix === 1 ? filePath : `${filePath.slice(0, -3)}-${suffix}.md`;
		const file = new ObsidianFile({ ...scope, connection: connection._id, path, kind: 'markdown', mime_type: 'text/markdown', modified_at: modifiedAt, last_source: 'streamient', [type]: item._id });
		// Claim the exact version serialized above and create the complete file in one transaction.
		// A path collision aborts the claim as well. Retry with a fresh, unmodified file.
		const bindAndPublish = (persist) => publish(async (session) => {
			const filter = { ...scope, _id: item._id, updatedAt: item.updatedAt, in_trash: { $ne: true }, 'obsidian_source.connection_id': item.obsidian_source?.connection_id ?? null, 'obsidian_source.file_id': item.obsidian_source?.file_id ?? null };
			if (options.move) filter['obsidian_source.export_pending'] = item.obsidian_source.export_pending ?? null;
			const binding = { connection_id: connection._id, file_id: file._id };
			const claimed = await Model.updateOne(filter, { $set: { obsidian_source: binding } }, { timestamps: false, session });
			if (!claimed.matchedCount) throw staleRecord();
			return persist(session);
		});
		try {
			await commitFileAtomic(connection, file, 'create', {
				blob, modifiedAt, source: 'streamient', updateRecord: typeof options.markdown === 'string', move: options.move,
				operationId: `streamient:${type}:${item._id}:create:${file._id}`,
			}, bindAndPublish);
			return file;
		} catch (err) {
			if (err.code === 11000 && err.keyPattern?.path) continue;
			if (err.code !== 'stale_record') throw err;
			const current = await Model.findOneAndUpdate({ ...scope, _id: item._id, 'obsidian_source.connection_id': connection._id }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).select('obsidian_source').lean();
			if (!current?.obsidian_source?.file_id) return null;
			return ObsidianFile.findOneAndUpdate({ ...scope, _id: current.obsidian_source.file_id, connection: connection._id, [type]: item._id, blob: { $ne: null } }, { $inc: { revision: 0 } }, { timestamps: false, returnDocument: 'after' });
		}
	}
}

function pendingProjectQuery(connection, preview = false) {
	const unlinked = { project: connection.project, in_trash: { $ne: true }, 'obsidian_source.connection_id': { $ne: connection._id } };
	if (preview) return { host_id: connection.host_id, ...unlinked };
	const pending = { 'obsidian_source.connection_id': connection._id, 'obsidian_source.export_pending': { $exists: true } };
	return { host_id: connection.host_id, $or: [unlinked, pending] };
}

async function pendingProjectItems(connection) {
	const query = pendingProjectQuery(connection, true);
	return Promise.all([
		Note.find(query).lean(),
		Memory.find(query).lean(),
		Url.find(query).lean(),
	]);
}

function staleProjectPipeline(connection, field, limit) {
	return [
		{ $match: { host_id: connection.host_id, project: connection.project, in_trash: { $ne: true }, 'obsidian_source.connection_id': connection._id } },
		{ $lookup: { from: ObsidianFile.collection.name, let: { file_id: '$obsidian_source.file_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$_id', '$$file_id'] }, { $eq: ['$host_id', connection.host_id] }, { $eq: ['$connection', connection._id] }] } } }], as: 'obsidian_files' } },
		{ $unwind: { path: '$obsidian_files', preserveNullAndEmptyArrays: true } },
		{ $match: { $or: [
			{ obsidian_files: { $exists: false } },
			{ 'obsidian_files.blob': null, 'obsidian_files.projection_detached': { $ne: true }, 'obsidian_files.project': connection.project, $expr: { $eq: ['$obsidian_files.' + field, '$_id'] } },
		] } },
		{ $limit: limit },
		{ $project: { _id: 1, 'obsidian_source.file_id': 1 } },
	];
}

async function staleProjectItemBatch(connection, limit) {
	const items = [];
	for (const projection of MARKDOWN_PROJECTIONS) {
		const remaining = limit - items.length;
		if (!remaining) break;
		const docs = await projection.Model.aggregate(staleProjectPipeline(connection, projection.field, remaining));
		for (const item of docs) {
			// A candidate can finish exporting or be rebound between the lookup and this transaction.
			const repaired = await withProjectGate(connection, (publish) => publish(async (session) => {
				const fileId = item.obsidian_source?.file_id || null;
				const scope = { connection: connection._id, host_id: connection.host_id };
				const file = fileId && await ObsidianFile.findOneAndUpdate({ ...scope, _id: fileId }, { $inc: { revision: 0 } }, { session, timestamps: false, returnDocument: 'after' });
				if (file && (file.blob || file.projection_detached || String(file.project) !== String(connection.project) || String(file[projection.field]) !== String(item._id))) return false;
				const binding = { _id: item._id, host_id: connection.host_id, project: connection.project, in_trash: { $ne: true }, 'obsidian_source.connection_id': connection._id, 'obsidian_source.file_id': fileId };
				const unlinked = await projection.Model.updateOne(binding, { $unset: { obsidian_source: '' } }, { timestamps: false, session });
				if (!unlinked.matchedCount) return false;
				if (file) {
					const removed = await ObsidianFile.deleteOne({ ...scope, _id: fileId, blob: null, revision: file.revision, [projection.field]: item._id }, { session });
					if (!removed.deletedCount) throw staleRecord();
					await ObsidianChange.deleteMany({ ...scope, file: fileId }, { session });
				}
				return true;
			}));
			if (repaired) items.push({ type: projection.type, item });
		}
	}
	return items;
}

async function pendingProjectItemBatch(connection, limit = OBSIDIAN_EXPORT_BATCH_SIZE, excluded = []) {
	const items = [];
	for (const projection of MARKDOWN_PROJECTIONS) {
		const remaining = limit - items.length;
		if (!remaining) break;
		const excludedIds = excluded.filter((candidate) => candidate.type === projection.type).map((candidate) => candidate.item._id);
		const query = { ...pendingProjectQuery(connection), ...(excludedIds.length ? { _id: { $nin: excludedIds } } : {}) };
		const docs = await projection.Model.find(query).sort({ _id: 1 }).limit(remaining).lean();
		items.push(...docs.map((item) => ({ type: projection.type, item })));
	}
	return items;
}

async function hasPendingProjectItems(connection) {
	for (const projection of MARKDOWN_PROJECTIONS) {
		if (await projection.Model.exists(pendingProjectQuery(connection))) return true;
	}
	return false;
}

async function hasStaleProjectItems(connection) {
	for (const projection of MARKDOWN_PROJECTIONS) {
		if ((await projection.Model.aggregate(staleProjectPipeline(connection, projection.field, 1))).length) return true;
	}
	return false;
}

// Older exports could stop after reserving the path but before binding the record.
// Only retire empty reservations. The existing stale-binding repair handles linked files.
async function removeOrphanReservations(connection, limit) {
	const scope = { host_id: connection.host_id, connection: connection._id, project: connection.project, kind: 'markdown', last_source: 'streamient', revision: 0, blob: null, size: 0, sha256: '', in_trash: false, projection_detached: { $ne: true } };
	const candidates = await ObsidianFile.find(scope).select('_id').limit(limit).lean();
	for (const { _id } of candidates) {
		await withProjectGate(connection, (publish) => publish(async (session) => {
			const options = { timestamps: false, session, returnDocument: 'after' };
			const file = await ObsidianFile.findOneAndUpdate({ ...scope, _id }, { $inc: { revision: 0 } }, options);
			if (!file) return;
			for (const { Model } of MARKDOWN_PROJECTIONS) {
				const linked = await Model.findOneAndUpdate({ host_id: scope.host_id, 'obsidian_source.connection_id': connection._id, 'obsidian_source.file_id': _id }, { $inc: { __v: 0 } }, options).select('_id').lean();
				if (linked) return;
			}
			await ObsidianFile.deleteOne({ ...scope, _id }, { session });
		}));
	}
}

async function exportProjectBatch(connection, limit = OBSIDIAN_EXPORT_BATCH_SIZE) {
	const files = [];
	await removeOrphanReservations(connection, limit);
	const candidates = await staleProjectItemBatch(connection, limit);
	candidates.push(...await pendingProjectItemBatch(connection, limit - candidates.length, candidates));
	for (const { type, item } of candidates) {
		const file = await syncStreamientItem(type, item._id, connection.host_id);
		if (file && (file.in_trash || file.blob) && String(file.connection) === String(connection._id)) files.push(file);
	}
	return { files, hasMore: await hasPendingProjectItems(connection) || await hasStaleProjectItems(connection) };
}

async function connectionFiles(connection, scope) {
	const files = [];
	let lastId = null;
	while (true) {
		const query = { connection: connection._id, host_id: connection.host_id, ...scopeMongoFilter(scope) };
		if (lastId) query._id = { $gt: lastId };
		const batch = await ObsidianFile.find(query).select('_id path kind mime_type size sha256 revision modified_at in_trash note memory url blob').sort({ _id: 1 }).limit(OBSIDIAN_REMOTE_BATCH_SIZE).lean();
		files.push(...batch);
		if (batch.length < OBSIDIAN_REMOTE_BATCH_SIZE) return files;
		lastId = batch.at(-1)._id;
	}
}

function reconcileManifestEntries(entries, files, scope) {
	const remoteFiles = files.filter((file) => file.in_trash || file.blob);
	const remoteByPath = new Map(remoteFiles.map((file) => [file.path, file]));
	const localPaths = new Set();
	const actions = [];
	for (const entry of entries) {
		const filePath = normalizeVaultPath(entry.path);
		if (isExcludedVaultPath(filePath)) {
			actions.push({ action: 'ignore', path: filePath, reason: 'excluded' });
			continue;
		}
		if (!pathInSyncScope(filePath, scope)) {
			actions.push({ action: 'ignore', path: filePath, reason: 'out_of_scope' });
			continue;
		}
		localPaths.add(filePath);
		const remote = remoteByPath.get(filePath);
		if (!remote) {
			actions.push({ action: 'upload', path: filePath, size: Number(entry.size || 0), base_revision: 0 });
			continue;
		}
		if (remote.sha256 === String(entry.sha256 || '').toLowerCase() && remote.in_trash === Boolean(entry.in_trash)) {
			actions.push({ action: 'noop', ...publicFile(remote) });
			continue;
		}
		const localModifiedAt = normalizedModifiedAt(entry.modified_at);
		const action = localModifiedAt.getTime() > new Date(remote.modified_at).getTime() ? 'upload' : remote.in_trash ? 'trash' : 'download';
		actions.push({ action, ...publicFile(remote), size: action === 'upload' ? Number(entry.size || 0) : remote.size, base_revision: remote.revision });
	}
	for (const file of remoteFiles) {
		if (localPaths.has(file.path) || !pathInSyncScope(file.path, scope)) continue;
		actions.push({ action: file.in_trash ? 'noop' : 'download', ...publicFile(file), base_revision: file.revision });
	}
	return actions;
}

async function registerDeviceOnConnection(connection, data) {
	const deviceId = String(data.device_id || '').trim().slice(0, 200);
	if (!deviceId) throw new ObsidianSyncError('device_id is required', 400, 'device_id_required');
	const existing = connection.devices.find((device) => device.device_id === deviceId);
	if (existing) {
		existing.name = String(data.device_name || existing.name || '').slice(0, 200);
		existing.platform = String(data.platform || existing.platform || '').slice(0, 100);
		existing.last_seen_at = new Date();
	} else {
		connection.devices.push({ device_id: deviceId, name: String(data.device_name || '').slice(0, 200), platform: String(data.platform || '').slice(0, 100), last_seen_at: new Date(), last_cursor: 0 });
	}
	await connection.save();
	return connection;
}

export async function listConnections(hostId, projectId = null) {
	const query = { host_id: hostId };
	if (projectId) query.project = projectId;
	return (await ObsidianConnection.find(query).sort({ createdAt: -1 }).lean()).map(publicConnection);
}

export async function createConnection(userId, hostId, data, ctx = {}) {
	const { projectId: project, release, publish } = await acquireProjectWrite(hostId, data.project_id, ctx);
	let connection;
	try {
		connection = await queryForSave(ObsidianConnection.findOne({ host_id: hostId, project }));
		if (!connection) {
			try {
				connection = await publish(async (session) => {
					const payload = {
						project,
						owner: userId,
						host_id: hostId,
						name: String(data.name || 'Obsidian vault').trim().slice(0, 200),
						streamient_folder: exportFolder(data.streamient_folder || 'Streamient'),
					};
					if (session) return (await ObsidianConnection.create([payload], { session }))[0];
					return ObsidianConnection.create(payload);
				});
				audit.log({ action: 'create', resource: 'obsidian_connection', resource_id: connection._id.toString(), user_id: userId, host_id: hostId, ...ctx });
			} catch (err) {
				if (err?.code !== 11000) throw err;
				connection = await queryForSave(ObsidianConnection.findOne({ host_id: hostId, project }));
				if (!connection) throw err;
			}
		}
	} finally {
		await release();
	}
	if (data.device_id) await registerDeviceOnConnection(connection, data);
	return publicConnection(connection);
}

export async function registerDevice(hostId, connectionId, data) {
	const connection = await queryForSave(ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }));
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	return publicConnection(await registerDeviceOnConnection(connection, data));
}

export async function updateConnection(hostId, connectionId, data, ctx = {}) {
	const set = {};
	if (data.enabled !== undefined) set.enabled = Boolean(data.enabled);
	if (data.name !== undefined) set.name = String(data.name || '').trim().slice(0, 200);
	if (data.streamient_folder !== undefined) {
		set.streamient_folder = exportFolder(data.streamient_folder || 'Streamient');
		const current = await ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }).select('streamient_folder').lean();
		if (!current) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
		if (set.streamient_folder !== current.streamient_folder && await ObsidianFile.exists({ connection: connectionId, host_id: hostId })) throw new ObsidianSyncError('Use project-folder relocation to move an existing synchronized folder', 409, 'folder_relocation_required');
	}
	const connection = await ObsidianConnection.findOneAndUpdate({ _id: connectionId, host_id: hostId }, { $set: set }, { returnDocument: 'after' });
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	audit.log({ action: 'update', resource: 'obsidian_connection', resource_id: String(connectionId), host_id: hostId, ...ctx });
	return publicConnection(connection);
}

function relocationFileQuery(connection, fromFolder, toFolder) {
	const source = scopePathFilter({ path: fromFolder, kind: 'folder' });
	const targetInsideSource = toFolder.startsWith(`${fromFolder}/`);
	return { connection: connection._id, host_id: connection.host_id, ...(targetInsideSource ? { $and: [source, { $nor: [scopePathFilter({ path: toFolder, kind: 'folder' })] }] } : source) };
}

function relocationFields(file, destination) {
	const fields = { path: destination, kind: vaultFileKind(destination), modified_at: new Date(), last_source: 'streamient', last_device_id: '' };
	if (fields.kind === 'markdown' || file.in_trash) return fields;
	fields.is_indexed = false;
	// Keep extracted content intact. Only the generated fallback embeds the old path.
	const fallback = `${path.posix.basename(file.path)}\n${file.path}`;
	const pending = file.blob && EXTRACTABLE_KINDS.has(fields.kind) && ['pending', 'processing'].includes(file.extraction_status);
	if (pending || file.text_content === fallback || file.text_content === attachmentText(file) || !EXTRACTABLE_KINDS.has(fields.kind)) fields.text_content = attachmentText(file, destination);
	if (pending) {
		fields.extraction_status = 'pending';
		fields.extraction_error = '';
	}
	return fields;
}

export async function relocateConnectionFolder(hostId, connectionId, data, ctx = {}) {
	const toFolder = exportFolder(data.streamient_folder);
	const connection = await connectionForWrite(hostId, connectionId);
	const activeFrom = connection.folder_relocation?.from || '';
	const activeTo = connection.folder_relocation?.to || '';
	if (!activeTo && toFolder === connection.streamient_folder) return { connection: publicConnection(connection), changes: [], moved: 0, remaining: 0, has_more: false };
	if (activeTo && activeTo !== toFolder) throw new ObsidianSyncError(`Finish moving the project folder to ${activeTo} first`, 409, 'folder_relocation_in_progress');
	const fromFolder = activeFrom || normalizeVaultPath(connection.streamient_folder);
	if (fromFolder.startsWith(`${toFolder}/`)) throw new ObsidianSyncError('The new project folder cannot contain the current project folder', 409, 'invalid_folder_relocation');
	const lock = await acquireManifestLock(connection._id);
	if (!lock) throw new ObsidianSyncError('Project synchronization is already running', 409, 'sync_in_progress');
	try {
		if (!activeTo) {
			const duplicate = await ObsidianConnection.exists({ _id: { $ne: connection._id }, host_id: hostId, enabled: true, streamient_folder: toFolder });
			if (duplicate) throw new ObsidianSyncError('Another project already uses that folder', 409, 'folder_already_owned');
			const targetFile = await ObsidianFile.exists({ connection: connection._id, host_id: hostId, ...scopePathFilter({ path: toFolder, kind: 'folder' }) });
			if (targetFile) throw new ObsidianSyncError('The destination already contains synchronized files', 409, 'folder_destination_not_empty');
			connection.folder_relocation = { from: fromFolder, to: toFolder, started_at: new Date() };
			await connection.save();
		}
		const query = relocationFileQuery(connection, fromFolder, toFolder);
		const files = await ObsidianFile.find(query).sort({ _id: 1 }).limit(OBSIDIAN_RELOCATION_BATCH_SIZE).lean();
		const moves = files.map((file) => {
			const relative = file.path.slice(fromFolder.length).replace(/^\//, '');
			return { file, previousPath: file.path, path: `${toFolder}/${relative}` };
		});
		if (moves.length) {
			const conflicts = await ObsidianFile.find({ connection: connection._id, host_id: hostId, _id: { $nin: moves.map(({ file }) => file._id) }, path: { $in: moves.map((move) => move.path) } }).select('path').lean();
			if (conflicts.length) throw new ObsidianSyncError(`The destination path ${conflicts[0].path} already exists`, 409, 'folder_path_conflict');
		}
		const changes = [];
		for (const move of moves) {
			let moved;
			try {
				moved = await withProjectGate(connection, (publish) => publish(async (session) => {
					const file = await ObsidianFile.findOneAndUpdate(
						{ _id: move.file._id, connection: connection._id, host_id: hostId, path: move.previousPath, revision: move.file.revision, blob: move.file.blob, extraction_status: move.file.extraction_status },
						{ $set: relocationFields(move.file, move.path), $inc: { revision: 1 } },
						{ returnDocument: 'after', session },
					);
					if (!file) return null;
					const change = await recordChange(connection, file, 'rename', { previousPath: move.previousPath, source: 'streamient', operationId: `streamient:folder:${file._id}:${file.revision}:${toFolder}` }, session);
					return { change, file };
				}));
			} catch (err) {
				if (err?.code === 11000) throw new ObsidianSyncError(`The destination path ${move.path} already exists`, 409, 'folder_path_conflict');
				throw err;
			}
			if (!moved) continue;
			await enqueueExtraction(moved.file);
			changes.push(moved.change);
			emitToTenant(hostId, 'obsidian:file-changed', publicChange(moved.change));
		}
		const remaining = await ObsidianFile.countDocuments(relocationFileQuery(connection, fromFolder, toFolder));
		if (!remaining) {
			connection.streamient_folder = toFolder;
			connection.folder_relocation = { from: '', to: '', started_at: null };
			connection.last_synced_at = new Date();
			connection.last_sync_status = 'success';
			connection.last_sync_error = '';
			await connection.save();
			audit.log({ action: 'update', resource: 'obsidian_connection', resource_id: String(connectionId), host_id: hostId, details: { streamient_folder: { from: fromFolder, to: toFolder } }, ...ctx });
		}
		if (changes.length) emitToTenant(hostId, 'counts:refresh', { project: String(connection.project) });
		return { connection: publicConnection(connection), changes: changes.map(publicChange), moved: changes.length, remaining, has_more: remaining > 0 };
	} finally {
		await releaseManifestLock(lock);
	}
}

export async function removeConnection(hostId, connectionId, ctx = {}) {
	const connection = await ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }).lean();
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	await deleteConnectionUploads(hostId, connection._id);
	await Promise.all([
		Note.updateMany({ host_id: hostId, 'obsidian_source.connection_id': connection._id }, { $unset: { obsidian_source: '' } }),
		Memory.updateMany({ host_id: hostId, 'obsidian_source.connection_id': connection._id }, { $unset: { obsidian_source: '' } }),
		Url.updateMany({ host_id: hostId, 'obsidian_source.connection_id': connection._id }, { $unset: { obsidian_source: '' } }),
		ObsidianChange.deleteMany({ connection: connection._id, host_id: hostId }),
		ObsidianManifestBatch.deleteMany({ connection: connection._id, host_id: hostId }),
		ObsidianRevision.deleteMany({ connection: connection._id, host_id: hostId }),
		ObsidianFile.deleteMany({ connection: connection._id, host_id: hostId }),
	]);
	await ObsidianConnection.deleteOne({ _id: connection._id, host_id: hostId });
	await removeDocumentsByFilter(hostId, 'vault_files', `connection_id:=\`${connection._id}\``).catch((err) => log.error({ err, connection_id: connection._id }, 'Obsidian Typesense connection cleanup failed'));
	// Shared ciphertext follows the same conservative retention policy as scheduled cleanup.

	audit.log({ action: 'delete', resource: 'obsidian_connection', resource_id: String(connectionId), host_id: hostId, ...ctx });
	emitToTenant(hostId, 'obsidian:connection-removed', { connection_id: String(connectionId), project_id: String(connection.project) });
	return { removed: true, retained_notes: true, retained_urls: true };
}

export async function requestSync(hostId, connectionId, ctx = {}) {
	const requestedAt = new Date();
	const connection = await ObsidianConnection.findOneAndUpdate(
		{ _id: connectionId, host_id: hostId, enabled: true },
		{ $set: { sync_requested_at: requestedAt, last_sync_status: 'syncing', last_sync_error: '' } },
		{ returnDocument: 'after' },
	);
	if (!connection) throw new ObsidianSyncError('Enabled Obsidian connection not found', 404, 'connection_not_found');
	audit.log({ action: 'sync', resource: 'obsidian_connection', resource_id: String(connectionId), host_id: hostId, ...ctx });
	emitToTenant(hostId, 'obsidian:sync-requested', { connection_id: String(connectionId), requested_at: requestedAt });
	return publicConnection(connection);
}

export async function reconcileManifest(userId, hostId, connectionId, data) {
	const connection = await connectionForWrite(hostId, connectionId);
	const scope = normalizeSyncScope(data.scope, connection);
	let manifestId = '';
	if (data.manifest_id) {
		manifestId = String(data.manifest_id).trim();
		if (!/^[a-zA-Z0-9_-]{8,100}$/.test(manifestId)) throw new ObsidianSyncError('Invalid manifest_id', 400, 'invalid_manifest_id');
		const batchIndex = Number(data.batch_index);
		if (data.complete !== true) {
			const batchFiles = Array.isArray(data.files) ? data.files : [];
			if (!Number.isSafeInteger(batchIndex) || batchIndex < 0 || batchIndex >= OBSIDIAN_MAX_MANIFEST_BATCHES) throw new ObsidianSyncError(`batch_index must be between 0 and ${OBSIDIAN_MAX_MANIFEST_BATCHES - 1}`, 400, 'invalid_batch_index');
			if (batchFiles.length > OBSIDIAN_MANIFEST_BATCH_SIZE) throw new ObsidianSyncError(`Manifest batches may contain at most ${OBSIDIAN_MANIFEST_BATCH_SIZE} files`, 413, 'manifest_batch_too_large');
			await ObsidianManifestBatch.updateOne(
				{ host_id: hostId, user: userId, connection: connection._id, manifest_id: manifestId, batch_index: batchIndex },
				{ $set: { files: batchFiles, expires_at: new Date(Date.now() + OBSIDIAN_MANIFEST_EXPIRY_MS) } },
				{ upsert: true, runValidators: true },
			);
			return { manifest_id: manifestId, batch_index: batchIndex, received: batchFiles.length, complete: false };
		}
		const batchCount = Number(data.batch_count);
		if (!Number.isSafeInteger(batchCount) || batchCount < 0 || batchCount > OBSIDIAN_MAX_MANIFEST_BATCHES) throw new ObsidianSyncError(`batch_count must be between 0 and ${OBSIDIAN_MAX_MANIFEST_BATCHES}`, 400, 'invalid_batch_count');
		const batches = await ObsidianManifestBatch.find({ host_id: hostId, user: userId, connection: connection._id, manifest_id: manifestId }).sort({ batch_index: 1 }).lean();
		if (batches.length !== batchCount || batches.some((batch, index) => batch.batch_index !== index)) throw new ObsidianSyncError('Manifest batches are incomplete', 409, 'manifest_incomplete');
		data = { ...data, files: batches.flatMap((batch) => batch.files || []) };
	}
	let previewExports = [];
	let exportsPending = false;
	if (data.preview === true) {
		const [notes, memories, urls] = await pendingProjectItems(connection);
		previewExports = [
			...notes.map((note) => ({ action: 'download', path: exportFilePath(connection, 'note', note.title), size: Buffer.byteLength(itemMarkdown('note', note)), preview: true })),
			...memories.map((memory) => ({ action: 'download', path: exportFilePath(connection, 'memory', memory.title), size: Buffer.byteLength(itemMarkdown('memory', memory)), preview: true })),
			...urls.map((url) => ({ action: 'download', path: exportFilePath(connection, 'url', url.title), size: Buffer.byteLength(itemMarkdown('url', url)), preview: true })),
		];
	} else {
		const lock = await acquireManifestLock(connection._id);
		if (!lock) throw new ObsidianSyncError('A vault manifest is already being reconciled', 409, 'sync_in_progress');
		try {
			const exported = await exportProjectBatch(connection);
			exportsPending = exported.hasMore;
		} finally {
			await releaseManifestLock(lock);
		}
	}
	const entries = Array.isArray(data.files) ? data.files : [];
	const remoteFiles = await connectionFiles(connection, scope);
	const actions = reconcileManifestEntries(entries, remoteFiles, scope);
	if (data.device_id) await registerDevice(hostId, connection._id, data);
	if (data.preview !== true) {
		connection.last_synced_at = new Date();
		connection.last_sync_status = 'success';
		connection.last_sync_error = '';
		connection.sync_requested_at = null;
		await ObsidianConnection.updateOne({ _id: connection._id, host_id: hostId }, { $set: { last_synced_at: connection.last_synced_at, last_sync_status: 'success', last_sync_error: '', sync_requested_at: null } });
	}
	const allActions = [...actions, ...previewExports];
	const result = { connection: publicConnection(connection), actions: data.preview === true && data.summary_only === true ? [] : allActions, summary: summarizeActions(allActions), cursor: connection.sequence || 0, exports_pending: exportsPending, manifest_id: manifestId || undefined, complete: true };
	if (manifestId) await ObsidianManifestBatch.deleteMany({ host_id: hostId, user: userId, connection: connection._id, manifest_id: manifestId });
	return result;
}

export async function materializeProjectExports(hostId, connectionId, data = {}) {
	const connection = await connectionForWrite(hostId, connectionId);
	const lock = await acquireManifestLock(connection._id);
	if (!lock) throw new ObsidianSyncError('Project exports are already being prepared', 409, 'sync_in_progress');
	try {
		const exported = await exportProjectBatch(connection);
		if (data.device_id) await registerDeviceOnConnection(connection, data);
		const actions = exported.files.map((file) => ({ action: file.in_trash ? 'trash' : 'download', ...publicFile(file) }));
		return { actions, summary: summarizeActions(actions), cursor: connection.sequence || 0, has_more: exported.hasMore };
	} finally {
		await releaseManifestLock(lock);
	}
}

export async function applyMutations(userId, hostId, connectionId, data) {
	const connection = await connectionForWrite(hostId, connectionId);
	const mutations = Array.isArray(data.mutations) ? data.mutations : [];
	if (!mutations.length || mutations.length > 100) throw new ObsidianSyncError('Provide 1 to 100 mutations', 400, 'invalid_mutation_count');
	const results = [];
	for (const mutation of mutations) results.push(await withProjectGate(connection, (publish) => applyMutation(connection, userId, mutation, 'obsidian', publish)));
	if (data.device_id) await registerDevice(hostId, connection._id, data);
	return { results, cursor: connection.sequence || 0 };
}

export async function getChanges(hostId, connectionId, options = {}) {
	const connection = await ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }).lean();
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	const after = Math.max(0, Number(options.after) || 0);
	const limit = Math.min(OBSIDIAN_CHANGE_PAGE_SIZE, Math.max(1, Number(options.limit) || OBSIDIAN_CHANGE_PAGE_SIZE));
	const changes = await ObsidianChange.find({ connection: connection._id, host_id: hostId, sequence: { $gt: after } }).sort({ sequence: 1 }).limit(limit).lean();
	const cursor = changes.at(-1)?.sequence || after;
	if (options.device_id) {
		await ObsidianConnection.updateOne(
			{ _id: connection._id, host_id: hostId, 'devices.device_id': options.device_id },
			{ $set: { 'devices.$.last_cursor': cursor, 'devices.$.last_seen_at': new Date() } },
		);
	}
	return { changes: changes.map(publicChange), cursor, has_more: changes.length === limit, sync_requested_at: connection.sync_requested_at };
}

export async function listConflicts(hostId, connectionId, limit = 100) {
	const connection = await ObsidianConnection.findOne({ _id: connectionId, host_id: hostId }).select('_id').lean();
	if (!connection) throw new ObsidianSyncError('Obsidian connection not found', 404, 'connection_not_found');
	const safeLimit = Math.min(250, Math.max(1, Number(limit) || 100));
	const changes = await ObsidianChange.find({ connection: connection._id, host_id: hostId, conflict: true }).sort({ sequence: -1 }).limit(safeLimit).lean();
	return changes.map(publicChange);
}

export async function getFile(hostId, fileId) {
	const file = await ObsidianFile.findOne({ _id: fileId, host_id: hostId }).lean();
	if (!file) throw new ObsidianSyncError('Synchronized file not found', 404, 'file_not_found');
	return file;
}

export async function getRevision(hostId, revisionId) {
	const revision = await ObsidianRevision.findOne({ _id: revisionId, host_id: hostId, expires_at: { $gt: new Date() } }).lean();
	if (!revision || !revision.blob) throw new ObsidianSyncError('Conflict revision not found or expired', 404, 'revision_not_found');
	return revision;
}

export async function getMarkdownContent(hostId, fileId) {
	const file = await getFile(hostId, fileId);
	if (file.kind !== 'markdown' || !file.blob) throw new ObsidianSyncError('Markdown content not found', 404, 'content_not_found');
	return (await readBlobBuffer(file.blob, hostId)).toString('utf8');
}

function escapeRegExp(value) {
	return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function resolveVaultPaths(hostId, connectionId, values) {
	const paths = [...new Set((Array.isArray(values) ? values : []).map((value) => String(value || '').split('|')[0].split('#')[0].trim()).filter(Boolean))].slice(0, 100);
	const results = [];
	for (const value of paths) {
		let normalized;
		try {
			normalized = normalizeVaultPath(value);
		} catch {
			continue;
		}
		const candidates = [normalized, ...(path.posix.extname(normalized) ? [] : [`${normalized}.md`])];
		let file = await ObsidianFile.findOne({ connection: connectionId, host_id: hostId, in_trash: false, blob: { $ne: null }, path: { $in: candidates } }).lean();
		if (!file && !normalized.includes('/')) {
			const suffix = path.posix.extname(normalized) ? normalized : `${normalized}.md`;
			file = await ObsidianFile.findOne({ connection: connectionId, host_id: hostId, in_trash: false, blob: { $ne: null }, path: { $regex: `(?:^|/)${escapeRegExp(suffix)}$`, $options: 'i' } }).lean();
		}
		if (!file) continue;
		results.push({ input: value, file_id: String(file._id), path: file.path, mime_type: file.mime_type, note_id: file.note ? String(file.note) : null, memory_id: file.memory ? String(file.memory) : null, url_id: file.url ? String(file.url) : null, download_url: `/api/v1/obsidian/files/${file._id}/content` });
	}
	return results;
}

export async function syncStreamientItem(type, itemId, hostId, options = {}) {
	const releaseAccountWork = await acquireTenantWork(hostId);
	try {
	if (!config.obsidian.enabled) return null;
	const Model = markdownProjection(type)?.Model;
	if (!Model) return null;
	const item = await Model.findOneAndUpdate({ _id: itemId, host_id: hostId, ...(options.item ? { project: options.item.project, updatedAt: options.item.updatedAt } : {}) }, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).select('+obsidian_source.export_pending').lean();
	if (!item || String(item._id) !== String(itemId) || item.host_id !== hostId) return null;
	if (options.returnRecord && (item.in_trash || !item.obsidian_source?.file_id || (options.expectedUpdatedAt && item.updatedAt.getTime() !== Date.parse(options.expectedUpdatedAt)))) throw staleRecord();
	await requireActiveProject(hostId, item.project);
	const connection = await ObsidianConnection.findOne({ project: item.project, host_id: hostId, enabled: true }).lean();
	let file = item.obsidian_source?.file_id ? await queryForSave(ObsidianFile.findOneAndUpdate({ _id: item.obsidian_source.file_id, host_id: hostId }, { $inc: { revision: 0 } }, { timestamps: false, returnDocument: 'after' })) : null;
	if (options.returnRecord && (!connection || !file || file.projection_detached || String(file.project) !== String(item.project) || String(file.connection) !== String(connection._id))) throw staleRecord();
	if (file && (file.kind !== 'markdown' || String(file[type]) !== String(itemId) || String(file.connection) !== String(item.obsidian_source.connection_id))) throw staleRecord();
	const existingRaw = typeof options.markdown !== 'string' && file?.blob ? (await readBlobBuffer(file.blob, hostId)).toString('utf8') : '';
	if (item.obsidian_source?.file_id && (!file || file.projection_detached || String(file.project) !== String(item.project) || (connection && String(file.connection) !== String(connection._id)))) {
		if (file) {
			const previousConnection = await ObsidianConnection.findOne({ _id: file.connection, host_id: hostId }).lean();
			if (!previousConnection) throw new ObsidianSyncError('The original vault connection is unavailable', 409, 'connection_not_found');
			const operationId = `streamient:${type}:${item._id}:${file._id}:move:${file.revision + 1}`;
			if (connection && !item.in_trash) {
				// Keep the original Markdown bound until both vaults commit under their project leases.
				const move = { connection: previousConnection, file: file.toObject(), operationId };
				return withProjectGate(previousConnection, (publishSource) => withProjectGate(connection, (publish) => exportProjectItem(connection, type, item, { ...options, existingRaw, move }, publish), publishSource));
			}
			file.projection_detached = true;
			await withProjectGate(previousConnection, (publish) => commitFileAtomic(previousConnection, file, 'trash', { modifiedAt: item.updatedAt || new Date(), source: 'streamient', updateRecord: false, operationId }, publish));
		}
		const detached = await Model.updateOne({ _id: itemId, host_id: hostId, project: item.project, updatedAt: item.updatedAt, 'obsidian_source.file_id': item.obsidian_source.file_id }, { $unset: { obsidian_source: '' } }, { timestamps: false });
		if (!detached.modifiedCount) return null;
		item.obsidian_source = undefined;
		file = null;
	}
	if (!connection) return null;
	if (!file) return item.in_trash ? null : withProjectGate(connection, (publish) => exportProjectItem(connection, type, item, { ...options, existingRaw }, publish));
	const exportToken = typeof options.markdown === 'string' ? undefined : item.obsidian_source?.export_pending;
	if (!exportToken && new Date(file.modified_at).getTime() > new Date(item.updatedAt).getTime() && typeof options.markdown !== 'string') return file;
	if (item.in_trash) {
		const changeTime = item.trashed_at || new Date();
		await withProjectGate(connection, (publish) => commitFileAtomic(connection, file, 'trash', {
			modifiedAt: changeTime,
			itemType: type,
			itemId,
			exportToken,
			source: 'streamient',
			updateRecord: false,
			operationId: `streamient:${type}:${item._id}:${file._id}:trash:${file.revision + 1}`,
		}, publish));
		return file;
	}
	const raw = typeof options.markdown === 'string' ? options.markdown : itemMarkdown(type, item, existingRaw);
	const blob = await storeBuffer(hostId, Buffer.from(raw), 'text/markdown');
	const changeTime = typeof options.markdown === 'string' ? new Date(Math.max(Date.now(), item.updatedAt.getTime() + 1)) : item.updatedAt || new Date();
	const committed = await withProjectGate(connection, (publish) => commitFileAtomic(connection, file, file.in_trash ? 'restore' : 'update', {
		blob,
		expectedUpdatedAt: options.expectedUpdatedAt,
		returnRecord: options.returnRecord,
		itemType: type,
		itemId,
		exportToken,
		modifiedAt: changeTime,
		source: 'streamient',
		updateRecord: typeof options.markdown === 'string',
		operationId: `streamient:${type}:${item._id}:${file._id}:update:${file.revision + 1}`,
	}, publish));
	return options.returnRecord ? committed.record : file;
	} finally { await releaseAccountWork(); }
}

export async function cleanupObsidianRetention(now = new Date()) {
	const cutoff = new Date(now.getTime() - OBSIDIAN_REVISION_RETENTION_MS);
	let purgedFiles = 0;
	for (const markdown of [true, false]) while (true) {
		const purged = await plainTransaction(async (session) => {
			const file = await ObsidianFile.findOneAndUpdate({ kind: markdown ? 'markdown' : { $ne: 'markdown' }, in_trash: true, trashed_at: { $lte: cutoff }, blob: { $ne: null } }, { $set: { blob: null, sha256: '', size: 0, text_content: '', extraction_status: 'not_needed', extraction_error: '', is_indexed: markdown } }, { session, returnDocument: 'before', timestamps: false }).lean();
			if (!file) return false;
			if (file.size) {
				const released = await ObsidianConnection.updateOne({ _id: file.connection, host_id: file.host_id }, { $inc: { storage_bytes: -file.size } }, { session });
				if (!released.matchedCount) throw new ObsidianSyncError('Obsidian connection disappeared', 404, 'connection_not_found');
			}
			return true;
		});
		if (!purged) break;
		purgedFiles++;
	}
	await ObsidianRevision.deleteMany({ expires_at: { $lte: now } });
	// shortcut: retain unreferenced blobs until collection-wide reference creation and GC share a write fence.

	return { purged_files: purgedFiles, deleted_blobs: 0 };
}

export async function processObsidianExtraction(fileId, hostId, { data, dedupKey, signal, assertOwnership, isOwner, withOwnership = (callback) => callback(undefined) } = {}) {
	signal?.throwIfAborted();
	// Jobs queued before the revision field already carry it in the dedup key.
	let revision = data?.revision;
	if (data && revision === undefined) {
		revision = Number(dedupKey?.split(':')[1]);
		if (!Number.isSafeInteger(revision) || revision < 1 || dedupKey !== `${fileId}:${revision}`) return null;
	}
	const releaseAccountWork = await acquireTenantWork(hostId);
	try {
		const filter = { _id: fileId, host_id: hostId, in_trash: false, extraction_status: { $in: ['pending', 'processing', 'failed'] } };
		if (data) filter.revision = revision;
		const file = await ObsidianFile.findOne(filter).lean();
		if (!file || !file.blob || !EXTRACTABLE_KINDS.has(file.kind)) return null;
		await requireActiveProject(hostId, file.project);
		const claimed = await withOwnership((session) => ObsidianFile.updateOne({ ...extractionFilter(file), extraction_status: filter.extraction_status }, { $set: { extraction_status: 'processing', extraction_error: '' } }, { session }));
		if (!claimed.matchedCount) return null;
		file.extraction_status = 'processing';
		try {
			const blob = await ObsidianBlob.findOne({ _id: file.blob, host_id: hostId }).lean();
			if (!blob) throw new Error('Synchronized blob not found');
			const text = await extractFileText(file, blob, signal);
			signal?.throwIfAborted();
			await assertOwnership?.();
			const state = { text_content: text, extraction_status: 'complete', extraction_error: '', is_indexed: false };
			const completed = await withOwnership((session) => ObsidianFile.updateOne({ ...extractionFilter(file), extraction_status: 'processing' }, { $set: state }, { session }));
			return completed.matchedCount ? { ...file, ...state } : null;
		} catch (err) {
			if (isOwner && !await isOwner()) throw err;
			await withOwnership((session) => extractionError(file, err, session), { allowAborted: true });
			throw err;
		}
	} finally { await releaseAccountWork(); }
}

export function createObsidianExtractionWorker() {
	return new MongoWorker({ queue: OBSIDIAN_EXTRACTION_QUEUE, concurrency: 1, stalledThresholdMs: 60 * 60 * 1000, handlerTimeoutMs: 60 * 60 * 1000, handler: async (job) => processObsidianExtraction(job.data.file_id, job.data.host_id, job) });
}

export async function deleteObsidianHostDirectory(hostId) {
	const { rm } = await import('node:fs/promises');
	for (const area of ['blobs', 'uploads', 'server', 'extract']) await rm(path.resolve(config.obsidian.vaultsDir, area, String(hostId)), { recursive: true, force: true });
}

export const __test = { removeOrphanReservations, staleProjectItemBatch, exportFilePath, pendingProjectQuery, normalizedModifiedAt, parsedMarkdown, itemMarkdown, projectMarkdownFile, commitFile, commitFileAtomic, bufferedEmit, emitBuffer, recordChange, nextSequence, renderCanonicalMarkdown, canvasText, conflictPath, publicFile, publicChange, applyMutation, normalizeSyncScope, pathInSyncScope, summarizeActions, registerDeviceOnConnection, reconcileManifestEntries, scopeMongoFilter };

import { attachItemHtml } from '../modules/item_html.js';
import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import striptags from 'striptags';
import { simpleParser } from 'mailparser';

import mongoose, { textWindowProjection } from '../model/mongoose.js';
import { Email } from '../model/email.js';
import { Tenant, bumpEmailListRevision } from '../modules/tenancy.js';
import { GraphLink } from '../model/graph_link.js';
import { Project } from '../model/project.js';
import { extractText } from './import_service.js';
import { detectFileType } from '../modules/file_detect.js';
import { searchCollection } from '../modules/typesense.js';
import { emitToTenant } from '../modules/socket.js';
import { invalidateGraphCache, removeLinksForItem } from './graph_service.js';
import * as audit from './audit_service.js';
import { sanitizeText } from '../modules/text_sanitize.js';
import { sanitizeEmailHtml } from '../modules/email_html_sanitizer.js';
import { indexEmailNow, indexEmailsNow } from './email_index_service.js';
import { cacheGet, cacheSet } from '../modules/cache.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('email-ingest');

const MAX_ATTACHMENT_SIZE = 50 * 1024 * 1024;
const GENERIC_ATTACHMENT_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/unknown', 'unknown/unknown']);
const EMAIL_DATE_SORT = { createdAt: -1, updatedAt: -1 };
const MCP_EMAIL_DATE_SORT = { ...EMAIL_DATE_SORT, _id: -1 };
const EMAIL_THREAD_FIELDS = '_id message_id references in_reply_to createdAt updatedAt';
const MAX_EMAIL_LIST_LIMIT = 100;
const MAX_MCP_THREAD_LIMIT = 50;
const THREAD_MESSAGE_ID_BATCH_SIZE = 250;
const MAX_THREAD_SNAPSHOT_ROWS = 512;
const MAX_THREAD_SNAPSHOT_BYTES = 64 * 1024;
const THREAD_SNAPSHOT_TTL_SECONDS = 120;
const MCP_EMAIL_FIELDS = 'project subject from to labels mailbox';
const MCP_THREAD_FIELDS = `${MCP_EMAIL_FIELDS} createdAt updatedAt`;
const MCP_EMAIL_SNAPSHOT_COLUMNS = EMAIL_THREAD_FIELDS.split(' ');
const MAX_EMAIL_LIST_SNAPSHOT_ROWS = 512;
const MAX_EMAIL_LIST_SNAPSHOT_BYTES = 256 * 1024;
const EMAIL_LIST_SNAPSHOT_TTL_SECONDS = 120;
const EMAIL_LIST_SNAPSHOT_CACHE_PREFIX = 'email-list:v5:';
const VALID_MAILBOXES = new Set(['inbox', 'archived', 'sent', 'spam']);

function emailIndexOptions(ctx = {}) {
	return {
		indexFn: ctx.indexEmailFn,
		indexManyFn: ctx.indexEmailsFn || ctx.indexEmailManyFn,
		removeFn: ctx.removeEmailIndexFn,
		removeManyFn: ctx.removeEmailIndexManyFn || ctx.removeEmailsIndexFn,
	};
}

function stringifyObjectId(value) {
	if (!value) return '';
	return value.toString ? value.toString() : String(value);
}

function canonicalMessageId(value) {
	const raw = String(value || '').trim();
	if (!raw) return '';
	return raw.replace(/^<+|>+$/g, '').trim().toLowerCase();
}

function getHeaderValue(headers, name) {
	if (!headers) return '';
	const stripHeaderName = (line) => String(line || '').replace(new RegExp(`^${name}\\s*:\\s*`, 'i'), '').trim();
	if (typeof headers === 'string') {
		const lines = headers.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/g);
		const found = lines.find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`));
		return stripHeaderName(found);
	}
	if (typeof headers.get === 'function') return headers.get(name) || headers.get(name.toLowerCase()) || '';
	const lowerName = name.toLowerCase();
	if (Array.isArray(headers)) {
		const found = headers.find((entry) => {
			const key = entry?.key || entry?.name || entry?.[0];
			return String(key || '').toLowerCase() === lowerName;
		});
		return found?.value || found?.[1] || stripHeaderName(found?.line) || '';
	}
	if (typeof headers === 'object') {
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() === lowerName) return value;
		}
	}
	return '';
}

function getParsedHeaderValue(parsed, name) {
	return getHeaderValue(parsed?.headers, name) || getHeaderValue(parsed?.headerLines, name);
}

function parseReferences(value) {
	if (!value) return [];
	if (Array.isArray(value)) {
		return [...new Set(value.map(canonicalMessageId).filter(Boolean))];
	}
	const text = String(value);
	const matches = text.match(/<[^>]+>/g) || text.split(/[\s,]+/g);
	return [...new Set(matches.map(canonicalMessageId).filter(Boolean))];
}

function extractEmailAddress(value) {
	const text = String(value || '').trim();
	if (!text) return '';
	const bracketMatch = text.match(/<([^<>]+)>/);
	const address = bracketMatch ? bracketMatch[1] : text;
	const emailMatch = address.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
	return String(emailMatch ? emailMatch[0] : address).trim().toLowerCase();
}

function normalizeRecipientList(value) {
	if (!value) return [];
	if (Array.isArray(value)) {
		return value
			.flatMap((entry) => {
				if (typeof entry === 'string') return extractEmailAddress(entry);
				if (entry?.address) return extractEmailAddress(entry.address);
				if (typeof entry?.value === 'string') return extractEmailAddress(entry.value);
				if (entry?.email) return extractEmailAddress(entry.email);
				if (entry?.text) return extractEmailAddress(entry.text);
				if (Array.isArray(entry?.value)) {
					return entry.value
						.map((item) => extractEmailAddress(item?.address || item?.text || item))
						.filter(Boolean);
				}
				if (entry?.value?.address) return extractEmailAddress(entry.value.address);
				return '';
			})
			.filter(Boolean);
	}
	if (typeof value === 'string') {
		return value
			.split(',')
			.map((item) => extractEmailAddress(item))
			.filter(Boolean);
	}
	if (value?.value && Array.isArray(value.value)) {
		return value.value
			.map((entry) => extractEmailAddress(entry?.address || entry?.text || entry))
			.filter(Boolean);
	}
	if (value?.address) return [extractEmailAddress(value.address)].filter(Boolean);
	return [];
}

function normalizeSlug(value) {
	return String(value || '')
		.trim()
		.toLowerCase()
		.replace(/[_\s]+/g, '-')
		.replace(/[^a-z0-9-]/g, '')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
}

function normalizeLabels(labels = []) {
	if (!Array.isArray(labels)) return [];
	return [...new Set(labels.map(normalizeSlug).filter(Boolean))];
}

function normalizeMailbox(mailbox) {
	const value = String(mailbox || '').trim().toLowerCase();
	return VALID_MAILBOXES.has(value) ? value : 'inbox';
}

function normalizeBodyText(parsed) {
	const text = String(parsed?.text || parsed?.text_content || parsed?.body_text || '').trim();
	if (text) return text;
	const html = String(parsed?.html || parsed?.html_content || parsed?.body_html || '').trim();
	if (!html) return '';
	return striptags(html, [], ' ').replace(/\s+/g, ' ').trim();
}

function normalizeHtmlContent(value) {
	const sanitized = sanitizeEmailHtml(value);
	return {
		html_content: sanitized.html,
		html_content_has_remote_images: sanitized.hasRemoteImages,
	};
}

function toBuffer(content, transferEncoding) {
	if (!content) return null;
	if (Buffer.isBuffer(content)) return content;
	if (typeof content === 'string') {
		const encoding = String(transferEncoding || '').toLowerCase();
		if (encoding === 'base64') return Buffer.from(content, 'base64');
		return Buffer.from(content, 'utf8');
	}
	return null;
}

async function extractAttachmentText(attachment) {
	const filename = attachment.filename || attachment.fileName || 'attachment.txt';
	const rawBuffer = toBuffer(
		attachment.content || attachment.contentBase64 || attachment.content_base64 || attachment.data,
		attachment.contentTransferEncoding || attachment.content_transfer_encoding || attachment.transferEncoding,
	);
	if (!rawBuffer || rawBuffer.length === 0) return '';
	if (rawBuffer.length > MAX_ATTACHMENT_SIZE) return '';

	const tmpPath = path.join(os.tmpdir(), `email-attachment-${crypto.randomUUID()}`);
	try {
		await fs.writeFile(tmpPath, rawBuffer);
		const declared = String(attachment.contentType || attachment.content_type || '').split(';', 1)[0].trim().toLowerCase();
		const mimeType = GENERIC_ATTACHMENT_TYPES.has(declared) ? (await detectFileType(tmpPath)).mimeType : declared;
		const { text } = await extractText(tmpPath, mimeType, filename);
		return (text || '').trim();
	} catch {
		return '';
	} finally {
		await fs.unlink(tmpPath).catch(() => {});
	}
}

async function extractAttachmentTextContent(attachments = []) {
	if (!Array.isArray(attachments) || attachments.length === 0) return '';
	const chunks = [];
	for (const attachment of attachments) {
		const text = await extractAttachmentText(attachment);
		if (text) chunks.push(text);
	}
	return chunks.join('\n\n').trim();
}

export async function parseEmailInput(data) {
	if (data?.raw_email) {
		const parsed = await simpleParser(data.raw_email);
		return {
			message_id: canonicalMessageId(parsed.messageId || getHeaderValue(parsed.headers, 'message-id')),
			references: parseReferences(parsed.references || getHeaderValue(parsed.headers, 'references')),
			in_reply_to: canonicalMessageId(parsed.inReplyTo || getHeaderValue(parsed.headers, 'in-reply-to')),
			from: normalizeRecipientList(parsed.from),
			to: normalizeRecipientList(parsed.to),
			cc: normalizeRecipientList(parsed.cc),
			bcc: normalizeRecipientList(parsed.bcc),
			subject: String(parsed.subject || '').trim(),
			text_content: normalizeBodyText(parsed),
			...normalizeHtmlContent(parsed.html),
			attachment_text_content: [String(parsed.attachment_text_content || ''), await extractAttachmentTextContent(parsed.attachments || [])].filter(Boolean).join('\n'),
			raw_hash: crypto.createHash('sha256').update(data.raw_email).digest('hex'),
		};
	}

	const parsed = data?.parsed_email || data?.mailparser || data;
	if (!parsed || typeof parsed !== 'object') {
		throw new Error('Provide raw_email or parsed_email');
	}

	return {
		message_id: canonicalMessageId(parsed.messageId || parsed.message_id || getParsedHeaderValue(parsed, 'message-id')),
		references: parseReferences(parsed.references || getParsedHeaderValue(parsed, 'references')),
		in_reply_to: canonicalMessageId(parsed.inReplyTo || parsed.in_reply_to || getParsedHeaderValue(parsed, 'in-reply-to')),
		from: normalizeRecipientList(parsed.from || getParsedHeaderValue(parsed, 'from') || parsed.sender || parsed.session?.sender || parsed.envelope?.from || parsed.envelope?.sender),
		to: normalizeRecipientList(parsed.to || getParsedHeaderValue(parsed, 'to') || parsed.recipients || parsed.recipient || parsed.rcpt_to || parsed.rcptTo || parsed.session?.recipient || parsed.envelope?.to || parsed.envelope?.recipient),
		cc: normalizeRecipientList(parsed.cc || getParsedHeaderValue(parsed, 'cc')),
		bcc: normalizeRecipientList(parsed.bcc || getParsedHeaderValue(parsed, 'bcc')),
		subject: String(parsed.subject || '').trim(),
		text_content: normalizeBodyText(parsed),
		...normalizeHtmlContent(parsed.html || parsed.html_content || parsed.body_html),
		attachment_text_content: [String(parsed.attachment_text_content || ''), await extractAttachmentTextContent(parsed.attachments || [])].filter(Boolean).join('\n'),
		raw_hash: typeof parsed.raw_hash === 'string' ? sanitizeText(parsed.raw_hash).trim() : '',
	};
}

export function parseForwardedEmailInput(data) {
	const parsed = data?.parsed_email || data?.mailparser || data;
	if (!parsed || typeof parsed !== 'object') {
		throw new Error('Provide forwarded email JSON');
	}

	return {
		message_id: canonicalMessageId(parsed.messageId || parsed.message_id || getParsedHeaderValue(parsed, 'message-id')),
		references: parseReferences(parsed.references || getParsedHeaderValue(parsed, 'references')),
		in_reply_to: canonicalMessageId(parsed.inReplyTo || parsed.in_reply_to || getParsedHeaderValue(parsed, 'in-reply-to')),
		from: normalizeRecipientList(parsed.from || getParsedHeaderValue(parsed, 'from') || parsed.sender || parsed.session?.sender || parsed.envelope?.from || parsed.envelope?.sender),
		to: normalizeRecipientList(getParsedHeaderValue(parsed, 'to') || parsed.to),
		cc: normalizeRecipientList(getParsedHeaderValue(parsed, 'cc') || parsed.cc),
		bcc: normalizeRecipientList(getParsedHeaderValue(parsed, 'bcc') || parsed.bcc),
		subject: String(parsed.subject || getParsedHeaderValue(parsed, 'subject') || '').trim(),
		text_content: normalizeBodyText(parsed),
		...normalizeHtmlContent(parsed.html || parsed.html_content || parsed.body_html),
		attachment_text_content: '',
		raw_hash: typeof parsed.raw_hash === 'string' ? sanitizeText(parsed.raw_hash).trim() : '',
	};
}

function normalizeEmailFilterInput(input) {
	if (Array.isArray(input)) return { from: input, subject: '' };
	if (input && typeof input === 'object') {
		return {
			from: Array.isArray(input.from) ? input.from : [input.from].filter(Boolean),
			subject: String(input.subject || ''),
		};
	}
	return { from: [], subject: '' };
}

export function matchesEmailFilter(filterText, fromAddresses = []) {
	const rules = String(filterText || '')
		.split(/[\n,]/)
		.map((rule) => rule.trim().toLowerCase())
		.filter(Boolean);
	if (!rules.length) return false;

	const input = normalizeEmailFilterInput(fromAddresses);
	const subject = input.subject.trim().toLowerCase();
	const exact = new Set();
	const domains = new Set();
	const localParts = new Set();
	const subjectParts = [];
	for (const rawRule of rules) {
		const subjectContainsMatch = rawRule.match(/^subject\s+contains\s*:\s*(.+)$/);
		const subjectMatch = rawRule.match(/^subject\s*:\s*(.+)$/);
		if (subjectContainsMatch || subjectMatch) {
			const value = String(subjectContainsMatch?.[1] || subjectMatch?.[1] || '').trim();
			if (value) subjectParts.push(value);
			continue;
		}

		const rule = rawRule.replace(/\*+$/, '');
		if (!rule) {
			continue;
		} else if (rule.endsWith('@')) {
			localParts.add(rule.slice(0, -1));
		} else if (rule.includes('@') && !rule.startsWith('@')) {
			exact.add(rule);
		} else {
			domains.add(rule.replace(/^@+/, ''));
		}
	}

	if (subject && subjectParts.some((part) => subject.includes(part))) return true;

	return (input.from || []).some((addr) => {
		const value = String(addr || '').trim().toLowerCase();
		if (!value) return false;
		if (exact.has(value)) return true;
		const atIndex = value.lastIndexOf('@');
		const local = atIndex === -1 ? value : value.slice(0, atIndex);
		const domain = atIndex === -1 ? '' : value.slice(atIndex + 1);
		if (local && localParts.has(local)) return true;
		return domain && domains.has(domain);
	});
}

function emailThreadIdentifiers(email = {}) {
	const ids = new Set();
	for (const value of [email.message_id, ...(email.references || []), email.in_reply_to]) {
		const id = canonicalMessageId(value);
		if (id) ids.add(id);
	}
	const fallback = email._id || email.id;
	if (!ids.size && fallback) ids.add(String(fallback));
	return [...ids];
}

function emailSortTime(email = {}) {
	const value = email.createdAt || email.updatedAt;
	const time = value ? new Date(value).getTime() : 0;
	return Number.isFinite(time) ? time : 0;
}

function compareMcpEmailDates(a, b) {
	return emailSortTime(b) - emailSortTime(a)
		|| (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity)
		|| (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity)
		|| stringifyObjectId(b._id).localeCompare(stringifyObjectId(a._id));
}

// Union-find over shared thread identifiers keeps grouping near-linear even when bridge messages merge large groups.
function groupEmailsByThread(emails = []) {
	const parent = emails.map((_email, index) => index);
	const find = (index) => {
		while (parent[index] !== index) index = parent[index] = parent[parent[index]];
		return index;
	};
	const owner = new Map();
	emails.forEach((email, index) => {
		for (const id of emailThreadIdentifiers(email)) {
			if (!owner.has(id)) owner.set(id, index);
			else {
				const a = find(owner.get(id));
				const b = find(index);
				if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
			}
		}
	});
	const groups = new Map();
	emails.forEach((email, index) => {
		const root = find(index);
		let group = groups.get(root);
		if (!group) groups.set(root, group = { identifiers: new Set(), email });
		else if (emailSortTime(email) > emailSortTime(group.email)) group.email = email;
		for (const id of emailThreadIdentifiers(email)) group.identifiers.add(id);
	});
	return [...groups.values()];
}

function collapseEmailsByThread(emails = []) {
	return groupEmailsByThread(emails).map((group) => group.email).sort((a, b) => emailSortTime(b) - emailSortTime(a));
}

async function attachLatestThreadEmails(host_id, projectId, emails = []) {
	if (!emails.length) return [];
	const identifiers = [...new Set(emails.flatMap((email) => emailThreadIdentifiers(email)))].filter(Boolean);
	if (!identifiers.length) return emails;

	const relatedQuery = {
		host_id,
		in_trash: { $ne: true },
		$or: [
			{ message_id: { $in: identifiers } },
			{ references: { $in: identifiers } },
			{ in_reply_to: { $in: identifiers } },
		],
	};
	if (projectId) relatedQuery.project = projectId;
	const related = await Email.find(relatedQuery).select(EMAIL_THREAD_FIELDS).sort(EMAIL_DATE_SORT).lean();
	const latestGroups = groupEmailsByThread([...emails, ...related]);
	const latestByIdentifier = new Map();
	for (const group of latestGroups) {
		for (const identifier of group.identifiers) latestByIdentifier.set(identifier, group.email);
	}

	return emails
		.map((email) => {
			const latest = emailThreadIdentifiers(email)
				.map((identifier) => latestByIdentifier.get(identifier))
				.filter(Boolean)
				.sort((a, b) => emailSortTime(b) - emailSortTime(a))[0] || email;
			return { ...email, thread_latest: latest };
		})
		.sort((a, b) => emailSortTime(b.thread_latest || b) - emailSortTime(a.thread_latest || a));
}

function buildEmailListQuery(host_id, projectId, filters = {}) {
	const query = { host_id, in_trash: false };
	if (projectId) query.project = projectId;
	if (filters.mailbox === 'trash') {
		query.in_trash = true;
	} else if (filters.mailbox) {
		query.mailbox = normalizeMailbox(filters.mailbox);
	}
	if (filters.label) query.labels = normalizeSlug(filters.label);
	return query;
}

async function reconcileEmailThreadLinks(email, host_id, options, changes) {
	const parentsChanged = !changes || changes.references !== undefined || changes.in_reply_to !== undefined || changes.in_trash !== undefined;
	const childrenChanged = !changes || changes.message_id !== undefined || changes.in_trash !== undefined;
	if (!parentsChanged && !childrenChanged) return;

	const refs = new Set([...(email.references || []), email.in_reply_to].map(canonicalMessageId).filter(Boolean));
	const messageId = canonicalMessageId(email.message_id);
	const scope = { host_id, in_trash: { $ne: true }, _id: { $ne: email._id } };
	const [parents, children] = await Promise.all([
		parentsChanged && !email.in_trash && refs.size ? Email.find({ ...scope, message_id: { $in: [...refs], $type: 'string', $gt: '' } }).select('_id').lean() : [],
		childrenChanged && !email.in_trash && messageId ? Email.find({ ...scope, $or: [{ references: messageId }, { in_reply_to: messageId }] }).select('_id owner').lean() : [],
	]);

	const pair = { host_id, source_type: 'emails', target_type: 'emails' };
	const now = new Date();
	const operations = [];
	function link(parent, child) {
		const filter = { ...pair, source_id: parent._id, target_id: child._id };
		const update = { $setOnInsert: { ...filter, label: 'thread', auto_thread: true, owner: child.owner, createdAt: now, updatedAt: now } };
		operations.push({ updateOne: { filter, update, upsert: true, timestamps: false } });
	}
	for (const parent of parents) link(parent, email);
	for (const child of children) link(email, child);

	// A user can also choose the label "thread". Only prune links we know we generated.
	const stale = { ...pair, label: 'thread', auto_thread: true };
	if (changes && parentsChanged) operations.push({ deleteMany: { filter: { ...stale, target_id: email._id, source_id: { $nin: parents.map((doc) => doc._id) } } } });
	if (changes && childrenChanged) operations.push({ deleteMany: { filter: { ...stale, source_id: email._id, target_id: { $nin: children.map((doc) => doc._id) } } } });
	if (!operations.length) return;
	// A later header edit can finish while the lookups above are running.
	// Fence graph changes against the saved headers without changing the user's edit time.
	const guard = { _id: email._id, host_id, in_trash: email.in_trash ? true : { $ne: true } };
	if (parentsChanged) {
		guard.references = email.references?.length ? [...email.references] : { $in: [[], null] };
		guard.in_reply_to = email.in_reply_to || { $in: ['', null] };
	}
	if (childrenChanged) guard.message_id = email.message_id || { $in: ['', null] };
	const result = await mongoose.connection.transaction(async (session) => {
		const locked = await Email.updateOne(guard, { $inc: { __v: 1 } }, { session, timestamps: false });
		if (!locked.matchedCount) return;
		return GraphLink.bulkWrite(operations, { session, ordered: false, throwOnValidationError: true });
	});
	if (!changes && result?.upsertedCount && !options.skipSideEffects) invalidateGraphCache(host_id).catch(() => {});
}

export async function linkSavedEmail(email, host_id, ctx = {}, changes) {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			await reconcileEmailThreadLinks(email, host_id, ctx, changes);
			return;
		} catch (err) {
			log.warn({ err, host_id, email_id: email._id, attempt }, 'Saved email thread link failed');
		}
	}
	return 'Email saved. Some thread links could not be created.';
}

function emailPayloadObject(email) {
	if (!email) return {};
	return typeof email.toObject === 'function' ? email.toObject() : { ...email };
}

export async function buildEmailRealtimePayload(host_id, email, options = {}) {
	const payload = emailPayloadObject(email);
	const thread = Array.isArray(options.thread) ? options.thread : [];
	let threadDocs = thread.length ? thread : [];

	if (!threadDocs.length && !payload.in_trash && payload._id && Email.db?.readyState === 1) {
		threadDocs = await collectThreadEmails({ host_id, in_trash: { $ne: true } }, [payload], { projection: EMAIL_THREAD_FIELDS }).catch(() => []);
		threadDocs.sort((a, b) => emailSortTime(b) - emailSortTime(a));
	}
	if (!threadDocs.length) threadDocs = [payload];

	const threadIdentifiers = new Set();
	const threadSourceIds = new Set();
	for (const item of threadDocs) {
		for (const id of emailThreadIdentifiers(item)) {
			threadIdentifiers.add(id);
		}
		const sourceId = stringifyObjectId(item._id);
		if (sourceId) threadSourceIds.add(sourceId);
	}

	return attachItemHtml('email', {
		...payload,
		thread_identifiers: [...threadIdentifiers],
		thread_source_ids: [...threadSourceIds],
	});
}

export async function emitEmailCreatedOrUpdated(host_id, event, email, options = {}) {
	const payload = await buildEmailRealtimePayload(host_id, email, options);
	emitToTenant(host_id, event, payload);
	if (options.emitCounts !== false) emitToTenant(host_id, 'counts:refresh');
	return payload;
}

async function persistEmail(userId, host_id, normalized, data, ctx = {}) {
	if (!normalized.subject && !normalized.text_content && !normalized.html_content && !normalized.attachment_text_content) {
		throw new Error('Email content is empty after normalization');
	}

	const inTrash = Boolean(data.in_trash);
	const byHash = !normalized.message_id && Boolean(normalized.raw_hash);
	if (byHash) await Email.init();
	const { projectId: project, release, publish } = await acquireProjectWrite(host_id, data.project, ctx);
	let email;
	let created;
	try {
		({ email, created } = await publish(async (session) => {
			const payload = {
				...normalized,
				source: data.source === 'emailforwarding' ? 'emailforwarding' : 'api',
				mailbox: normalizeMailbox(data.mailbox),
				host_id,
				is_indexed: false,
				labels: inTrash ? [] : normalizeLabels(data.labels),
				project,
				owner: userId,
				in_trash: inTrash,
				trashed_at: inTrash ? (data.trashed_at || new Date()) : null,
			};
			if (!normalized.message_id && !byHash) {
				const doc = session ? (await Email.create([payload], { session }))[0] : await Email.create(payload);
				await bumpEmailListRevision(host_id, session);
				return { email: doc, created: true };
			}

			// Match historical hashes too. The partial unique index protects concurrent
			// inserts across projects without changing or removing any historical row.
			const filter = byHash ? { host_id, raw_hash: normalized.raw_hash } : { host_id, project, message_id: normalized.message_id };
			if (byHash) payload.raw_hash_guard = true;
			const now = new Date();
			const result = await Email.findOneAndUpdate(
				filter,
				{ $setOnInsert: { ...payload, createdAt: now, updatedAt: now } },
				{ upsert: true, timestamps: false, returnDocument: 'after', includeResultMetadata: true, session },
			);
			if (byHash && String(result.value.project) !== String(project)) throw Object.assign(new Error('Email message already exists'), { code: 'email_already_exists', status: 409 });
			if ((ctx.channel === 'mcp' || ctx.compact) && result.lastErrorObject.updatedExisting && result.value.in_trash) throw Object.assign(new Error('Email already in Trash'), { code: 'email_in_trash', status: 409 });
			if (!result.lastErrorObject.updatedExisting) await bumpEmailListRevision(host_id, session);
			return { email: result.value, created: !result.lastErrorObject.updatedExisting };
		}));
	} catch (err) {
		if (err?.code === 11000 && err.keyPattern?.host_id && (err.keyPattern.message_id || err.keyPattern.raw_hash)) throw Object.assign(new Error('Email message already exists'), { code: 'email_already_exists', status: 409 });
		throw err;
	} finally {
		await release();
	}

	const link_warning = await linkSavedEmail(email, host_id, ctx);
	if (created && !ctx.skipSideEffects) {
		email.is_indexed = await indexEmailNow(host_id, email, emailIndexOptions(ctx));
		await emitEmailCreatedOrUpdated(host_id, 'email:created', email);
		invalidateGraphCache(host_id).catch(() => {});
		audit.log({ action: 'create', resource: 'email', resource_id: email._id.toString(), user_id: userId, host_id, ...ctx });
	}
	return link_warning ? { ...emailPayloadObject(email), link_warning } : email;
}

export async function ingestEmail(userId, host_id, data, ctx = {}) {
	// Parsing/extraction runs before the project lease; the fence is held only
	// around the destination-record persist in persistEmail.
	const normalized = await parseEmailInput(data);
	return persistEmail(userId, host_id, normalized, data, ctx);
}

export async function ingestForwardedEmail(userId, host_id, data, ctx = {}) {
	const normalized = parseForwardedEmailInput(data);
	return persistEmail(userId, host_id, normalized, { ...data, source: 'emailforwarding' }, ctx);
}

export async function applyProjectEmailFilterToInbox(host_id, projectId, ctx = {}) {
	const project = await Project.findOne({ _id: projectId, host_id }).select('_id email_filter').lean();
	if (!project) return null;

	const filterText = String(project.email_filter || '').trim();
	if (!filterText) {
		return {
			project: stringifyObjectId(project._id),
			filter_configured: false,
			processed: 0,
			matched: 0,
			moved: 0,
			email_ids: [],
		};
	}

	const inbox = { host_id, project: project._id, mailbox: 'inbox', in_trash: { $ne: true } };
	const candidates = await Email.find(inbox).select('_id from subject labels updatedAt').lean();
	const matched = candidates.filter((email) => matchesEmailFilter(filterText, email));
	const updatedEmails = [];
	const trashed_at = new Date();
	// Use each conditional write result for indexing, notifications and the
	// response. A concurrent edit, move or archive drops that row from the batch.
	for (let i = 0; i < matched.length; i += 20) {
		const batch = await mongoose.connection.transaction(async (session) => {
			const moved = [];
			for (const { _id, subject, from, labels, updatedAt } of matched.slice(i, i + 20)) {
				const email = await Email.findOneAndUpdate(
					{ ...inbox, _id, subject: subject ?? null, from: from ?? null, labels: labels ?? null, updatedAt: updatedAt ?? null },
					{ $set: { in_trash: true, labels: [], trashed_at, is_indexed: false } },
					{ returnDocument: 'after', session },
				).lean();
				if (email) moved.push(email);
			}
			if (moved.length) await bumpEmailListRevision(host_id, session);
			return moved;
		});
		updatedEmails.push(...batch);
	}
	const moved = updatedEmails.length;

	if (moved && !ctx.skipSideEffects) {
		await indexEmailsNow(host_id, updatedEmails, emailIndexOptions(ctx));
		for (const email of updatedEmails) {
			await emitEmailCreatedOrUpdated(host_id, 'email:updated', email, { emitCounts: false, thread: [email] });
		}
		emitToTenant(host_id, 'counts:refresh', { project: stringifyObjectId(project._id) });
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) {
			audit.log({
				action: 'update',
				resource: 'email',
				resource_id: 'project-email-filter',
				host_id,
				details: { project: stringifyObjectId(project._id), processed: candidates.length, matched: matched.length, moved },
				...ctx,
			});
		}
	}

	return {
		project: stringifyObjectId(project._id),
		filter_configured: true,
		processed: candidates.length,
		matched: matched.length,
		moved,
		email_ids: updatedEmails.map((email) => stringifyObjectId(email._id)),
	};
}

// Seek to the first unseen thread in the same order as compareMcpEmailDates.
// Older messages can lack either timestamp. Keep each stream index-sortable.
function emailDateCases(anchor) {
	if (!anchor) return [{ createdAt: { $ne: null } }, { createdAt: null, updatedAt: { $ne: null } }, { createdAt: null, updatedAt: null }];
	const time = new Date(emailSortTime(anchor));
	const id = { $lte: anchor._id };
	const created = [{ createdAt: { $lt: time } }];
	if (anchor.createdAt) {
		if (anchor.updatedAt) created.push({ createdAt: time, updatedAt: { $lt: anchor.updatedAt } }, { createdAt: time, updatedAt: null });
		created.push({ createdAt: time, updatedAt: anchor.updatedAt ?? null, _id: id });
	}
	const legacy = [{ updatedAt: { $lt: time } }];
	if (anchor.createdAt) legacy.push({ updatedAt: time });
	else if (anchor.updatedAt) legacy.push({ updatedAt: time, _id: id });
	const cases = [{ $or: created }, { createdAt: null, $or: legacy }];
	if (time >= 0) cases.push({ createdAt: null, updatedAt: null, ...(!anchor.createdAt && !anchor.updatedAt && { _id: id }) });
	return cases;
}

async function* scanMcpEmailDates(query, limit, anchor) {
	// Each date case uses the same compound index sort. Merge the indexed
	// cursors to preserve the timestamp fallback for existing emails.
	const cases = emailDateCases(anchor);
	const cursors = cases.map((filter) => Email.find({ ...query, ...filter }, EMAIL_THREAD_FIELDS)
		.sort(MCP_EMAIL_DATE_SORT).lean().cursor({ batchSize: limit }));
	try {
		const initial = await Promise.allSettled(cursors.map((cursor) => cursor.next()));
		const failure = initial.find(({ status }) => status === 'rejected');
		if (failure) throw failure.reason;
		const heads = initial.map(({ value }) => value);
		while (true) {
			let best = -1;
			for (const [index, email] of heads.entries()) {
				if (email && (best === -1 || compareMcpEmailDates(email, heads[best]) < 0)) best = index;
			}
			if (best === -1) break;
			yield heads[best];
			heads[best] = await cursors[best].next();
		}
	} finally {
		await Promise.allSettled(cursors.map((cursor) => cursor.close()));
	}
}

function mcpEmailListRow(email, fields) {
	const row = { _id: email._id, thread_latest_id: email._id };
	for (const field of fields.split(' ')) row[field] = email[field];
	return row;
}

async function scanMcpThreads(query, start, limit, anchor) {
	const rows = [];
	const seen = new Set();
	const candidates = [];
	let threads = 0;

	async function appendThreads() {
		// Include bridges older than this page before selecting the next thread.
		const members = await collectThreadEmails(query, candidates, { projection: EMAIL_THREAD_FIELDS });
		for (const member of members) seen.add(stringifyObjectId(member._id));
		// A member below the boundary may belong to an already returned thread.
		if (anchor) members.sort(compareMcpEmailDates);
		for (const email of collapseEmailsByThread(members)) {
			if (anchor && compareMcpEmailDates(email, anchor) < 0) continue;
			if (threads++ < start) continue;
			rows.push(email);
		}
		candidates.length = 0;
	}

	for await (const email of scanMcpEmailDates(query, limit, anchor)) {
		if (seen.has(stringifyObjectId(email._id))) continue;
		candidates.push(email);
		if (candidates.length < limit - rows.length) continue;
		await appendThreads();
		if (rows.length === limit) break;
	}
	if (candidates.length) await appendThreads();
	return rows;
}

export async function listEmails(host_id, projectId, { page = 1, limit = 50, mailbox, label, offset, mcp = false } = {}) {
	const safePage = Math.max(1, parseInt(page, 10) || 1);
	const safeLimit = Math.min(MAX_EMAIL_LIST_LIMIT, Math.max(1, parseInt(limit, 10) || 50));
	const start = offset === undefined ? (safePage - 1) * safeLimit : Number(offset);
	if (!Number.isSafeInteger(start) || start < 0) throw Object.assign(new Error('offset must be a nonnegative integer'), { status: 400 });
	const query = buildEmailListQuery(host_id, projectId, { mailbox, label });
	if (mcp && !mailbox && !label) return loadMcpEmailPage(query, await scanMcpThreads(query, start, safeLimit), MCP_EMAIL_FIELDS);
	const emails = await Email.find(query)
		.select(EMAIL_THREAD_FIELDS)
		.sort(EMAIL_DATE_SORT)
		.lean();
	const collapsed = collapseEmailsByThread(emails);
	const rows = (await attachLatestThreadEmails(host_id, projectId, collapsed)).slice(start, start + safeLimit);
	// Thread grouping and ordering use slim rows; full documents are loaded only for the returned page and its latest thread emails.
	const ids = [...new Set(rows.flatMap((email) => [stringifyObjectId(email._id), stringifyObjectId(email.thread_latest?._id)]).filter(Boolean))];
	const projection = mcp ? MCP_EMAIL_FIELDS : undefined;
	const full = new Map((ids.length ? await Email.find({ _id: { $in: ids }, host_id }, projection).lean() : []).map((doc) => [stringifyObjectId(doc._id), doc]));
	return rows.map((email) => {
		const doc = full.get(stringifyObjectId(email._id)) || email;
		if (mcp) return { ...doc, thread_latest_id: email.thread_latest?._id || doc._id };
		return { ...doc, thread_latest: full.get(stringifyObjectId(email.thread_latest?._id)) || doc };
	});
}

function invalidEmailCursor(status = 409) {
	return Object.assign(new Error('The email cursor is invalid or the list changed. Restart at page 1.'), { code: 'invalid_email_cursor', status });
}

function emailSnapshotRecord(row) {
	return JSON.stringify(MCP_EMAIL_SNAPSHOT_COLUMNS.map((field) => row[field]));
}

// Load display fields only for the returned page. Reject edits between selection and hydration.
async function loadMcpEmailPage(query, rows, fields) {
	if (!rows.length) return [];
	if (rows.some((row) => !row)) throw invalidEmailCursor();
	const ids = rows.map((row) => row._id);
	const page = await Email.find({ ...query, _id: { $in: ids } }, `${MCP_EMAIL_FIELDS} ${EMAIL_THREAD_FIELDS}`).lean();
	const docs = new Map(page.map((row) => [String(row._id), row]));
	return rows.map((row) => {
		const doc = docs.get(String(row._id));
		if (!doc || emailSnapshotRecord(doc) !== emailSnapshotRecord(row)) throw invalidEmailCursor();
		return mcpEmailListRow(doc, fields);
	});
}

async function readEmailListSnapshot(query) {
	const rows = [];
	let bytes = 0;
	const cursor = Email.find(query, EMAIL_THREAD_FIELDS).limit(MAX_EMAIL_LIST_SNAPSHOT_ROWS + 1).lean().cursor({ batchSize: 50 });
	try {
		for await (const row of cursor) {
			const record = emailSnapshotRecord(row);
			bytes += Buffer.byteLength(record);
			if (rows.length === MAX_EMAIL_LIST_SNAPSHOT_ROWS || bytes > MAX_EMAIL_LIST_SNAPSHOT_BYTES) return null;
			rows.push({ row, record });
		}
	} finally {
		await cursor.close?.();
	}
	rows.sort((a, b) => String(a.row._id).localeCompare(String(b.row._id)));
	const hash = crypto.createHash('sha256');
	for (const { record } of rows) hash.update(record).update('\n');
	return { rows: rows.map(({ row }) => row), fingerprint: hash.digest('hex') };
}

function emailBoundary(row) {
	return crypto.createHash('sha256').update(emailSnapshotRecord(row)).digest('hex');
}

async function emailListVersion(host_id) {
	// The transactional revision covers overlapping and same-millisecond writes.
	// Indexed timestamps also detect changes from older writers during upgrades.
	const latest = (in_trash) => Email.findOne({ host_id, in_trash }, '_id updatedAt').sort({ updatedAt: -1, _id: -1 }).lean();
	const [active, trashed, tenant] = await Promise.all([
		latest(false),
		latest(true),
		Tenant.findOne({ host_id }, 'email_list_revision').lean(),
	]);
	return JSON.stringify([active?._id, active?.updatedAt, trashed?._id, trashed?.updatedAt, tenant?.email_list_revision ?? 0]);
}

export async function listEmailPage(host_id, projectId, { userId, cursor, page, limit = 50, mailbox, label, offset } = {}) {
	if (cursor !== undefined && (page !== undefined || offset !== undefined)) throw invalidEmailCursor(400);
	if (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(cursor))) throw invalidEmailCursor();

	const start = offset === undefined ? ((page ?? 1) - 1) * limit : Number(offset);
	if (!Number.isSafeInteger(start) || start < 0 || start % limit !== 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_EMAIL_LIST_LIMIT || (page !== undefined && (!Number.isSafeInteger(page) || page < 1))) {
		throw Object.assign(new Error('Use a positive page and a limit from 1 to 100.'), { status: 400 });
	}

	const query = buildEmailListQuery(host_id, projectId, { mailbox, label });
	const scope = JSON.stringify([String(userId), query, limit]);
	const cached = cursor ? await cacheGet(EMAIL_LIST_SNAPSHOT_CACHE_PREFIX + cursor).catch(() => null) : null;
	if (cursor && (!userId || !cached || cached.scope !== scope || cached.expiresAt <= Date.now())) throw invalidEmailCursor();

	// Small lists validate all membership and thread edges. Large lists use
	// a fixed-size boundary and check the tenant's version around the seek.
	const snapshot = userId && !cached?.boundary && (cached || start === 0) ? await readEmailListSnapshot(query) : null;
	const position = cached?.position ?? start;
	let continuation;
	let emails;
	let has_more;
	if (snapshot) {
		if (cached && cached.fingerprint !== snapshot.fingerprint) throw invalidEmailCursor();
		const orderedIds = cached?.orderedIds ?? collapseEmailsByThread(snapshot.rows.sort(compareMcpEmailDates)).map(({ _id }) => String(_id));
		const ids = orderedIds.slice(position, position + limit);
		const versions = new Map(snapshot.rows.map((row) => [String(row._id), row]));
		emails = await loadMcpEmailPage(query, ids.map((id) => versions.get(id)), MCP_THREAD_FIELDS);
		has_more = position + limit < orderedIds.length;
		continuation = { orderedIds, fingerprint: snapshot.fingerprint };
	} else {
		const version = userId ? await emailListVersion(host_id) : null;
		let anchor;
		if (cached) {
			if (!cached.boundary || cached.version !== version) throw invalidEmailCursor();
			anchor = await Email.findOne({ ...query, _id: cached.id }, EMAIL_THREAD_FIELDS).lean();
			if (!anchor || emailBoundary(anchor) !== cached.boundary) throw invalidEmailCursor();
		}
		const rows = await scanMcpThreads(query, anchor ? 0 : position, limit + 1, anchor);
		if (anchor && String(rows[0]?._id) !== cached.id) throw invalidEmailCursor();
		emails = await loadMcpEmailPage(query, rows.slice(0, limit), MCP_THREAD_FIELDS);
		has_more = rows.length > limit;
		if (userId && (has_more || cached)) {
			if (version !== await emailListVersion(host_id)) throw invalidEmailCursor();
			if (has_more) continuation = { id: String(rows[limit]._id), boundary: emailBoundary(rows[limit]), version };
		}
	}
	const expiresAt = cached?.expiresAt ?? Date.now() + EMAIL_LIST_SNAPSHOT_TTL_SECONDS * 1000;
	const ttl = Math.ceil((expiresAt - Date.now()) / 1000);
	if (ttl <= 0) throw invalidEmailCursor();
	let next_cursor = null;
	if (has_more && continuation) {
		const token = crypto.randomUUID();
		const saved = await cacheSet(EMAIL_LIST_SNAPSHOT_CACHE_PREFIX + token, { scope, expiresAt, position: position + limit, ...continuation }, ttl).catch(() => false);
		if (saved) next_cursor = token;
	}
	const next_page = has_more && !next_cursor ? position / limit + 2 : null;
	return { emails, has_more, next_cursor, next_page };
}

export async function listEmailIds(host_id, projectId, { mailbox, label } = {}) {
	const emails = await Email.find(buildEmailListQuery(host_id, projectId, { mailbox, label }))
		.select('_id message_id references in_reply_to createdAt updatedAt')
		.sort(EMAIL_DATE_SORT)
		.lean();
	return collapseEmailsByThread(emails).map((email) => stringifyObjectId(email._id)).filter(Boolean);
}

export async function getEmail(host_id, emailId, { mcp = false, range, bodyRange, attachmentOnly = false } = {}) {
	const query = { _id: emailId, host_id, ...(mcp ? { in_trash: { $ne: true } } : {}) };
	if (!range && !bodyRange) return Email.findOne(query, mcp ? '-attachment_text_content' : undefined).lean();
	const windows = {
		...(range ? { attachment_text: textWindowProjection('$attachment_text_content', range) } : {}),
		...(bodyRange ? { body_text: textWindowProjection('$text_content', bodyRange) } : {}),
	};
	const metadata = bodyRange && !attachmentOnly ? { subject: 1, mailbox: 1, labels: 1, from: 1, to: 1, cc: 1, bcc: 1, source: 1, in_trash: 1, createdAt: 1, updatedAt: 1 } : {};
	const [email] = await Email.aggregate([
		{ $match: Email.findOne(query).cast(Email) },
		...(attachmentOnly || bodyRange ? [{ $project: { _id: 1, project: 1, ...metadata, ...windows } }] : [{ $set: windows }, { $unset: ['attachment_text_content', 'raw_hash_guard'] }]),
	]);
	return email;
}

export async function updateEmail(host_id, emailId, data, ctx = {}) {
	const current = await Email.findOne({ _id: emailId, host_id }, ctx.user_id ? undefined : 'project').lean();
	if (!current) return null;
	await requireActiveProject(host_id, data.project !== undefined ? data.project : current.project);
	const update = {};
	if (data.subject !== undefined) update.subject = String(data.subject || '').trim();
	if (data.text_content !== undefined) update.text_content = String(data.text_content || '');
	if (data.html_content !== undefined || data.html !== undefined || data.body_html !== undefined) {
		const sanitized = normalizeHtmlContent(data.html_content ?? data.html ?? data.body_html);
		update.html_content = sanitized.html_content;
		update.html_content_has_remote_images = sanitized.html_content_has_remote_images;
	}
	if (data.attachment_text_content !== undefined) update.attachment_text_content = String(data.attachment_text_content || '');
	if (data.message_id !== undefined) update.message_id = canonicalMessageId(data.message_id);
	if (data.references !== undefined) update.references = parseReferences(data.references);
	if (data.in_reply_to !== undefined) update.in_reply_to = canonicalMessageId(data.in_reply_to);
	if (data.from !== undefined) update.from = normalizeRecipientList(data.from);
	if (data.to !== undefined) update.to = normalizeRecipientList(data.to);
	if (data.cc !== undefined) update.cc = normalizeRecipientList(data.cc);
	if (data.bcc !== undefined) update.bcc = normalizeRecipientList(data.bcc);
	if (data.project !== undefined) update.project = data.project;
	if (data.mailbox !== undefined) update.mailbox = normalizeMailbox(data.mailbox);
	if (data.labels !== undefined) update.labels = normalizeLabels(data.labels);
	if (data.in_trash !== undefined) {
		update.in_trash = Boolean(data.in_trash);
		update.trashed_at = update.in_trash ? (data.trashed_at || new Date()) : null;
		if (update.in_trash) update.labels = [];
	}
	update.is_indexed = false;

	// A move must hold the destination project's write lease across the update,
	// fenced atomically with the record write so a deactivated project is rejected.
	const write = data.project !== undefined ? await acquireProjectWrite(host_id, data.project) : null;
	let email;
	try {
		const apply = async (session) => {
			const saved = await Email.findOneAndUpdate(
				{ _id: emailId, host_id, ...(ctx.expected_project ? { project: ctx.expected_project } : {}), ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at), in_trash: { $ne: true } } : {}) },
				{ $set: update },
				{ returnDocument: 'after', session },
			);
			if (saved) await bumpEmailListRevision(host_id, session);
			return saved;
		};
		email = write ? await write.publish(apply) : await mongoose.connection.transaction(apply);
	} finally {
		if (write) await write.release();
	}

	if (email) {
		const link_warning = await linkSavedEmail(email, host_id, ctx, update);
		let payload;
		if (!ctx.skipSideEffects) {
			email.is_indexed = await indexEmailNow(host_id, email, emailIndexOptions(ctx));
			payload = await emitEmailCreatedOrUpdated(host_id, 'email:updated', email);
			invalidateGraphCache(host_id).catch(() => {});
		}
		if (ctx.user_id) {
			const details = audit.diffSnapshot(current, email);
			audit.log({ action: 'update', resource: 'email', resource_id: emailId, host_id, details, ...ctx });
		}
		if (ctx.returnRealtimePayload && payload) return link_warning ? { ...payload, link_warning } : payload;
		if (link_warning) return { ...emailPayloadObject(email), link_warning };
	}

	return email;
}

export async function deleteEmail(host_id, emailId, ctx = {}) {
	const email = await mongoose.connection.transaction(async (session) => {
		const deleted = await Email.findOneAndUpdate(
			{ _id: emailId, host_id, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
			{ $set: { in_trash: true, labels: [], trashed_at: new Date(), is_indexed: false } },
			{ returnDocument: 'after', session },
		);
		if (deleted) {
			// Finish cleanup before a restore can publish new thread links.
			await removeLinksForItem(host_id, deleted._id, session);
			await bumpEmailListRevision(host_id, session);
		}
		return deleted;
	});
	if (email) {
		await indexEmailNow(host_id, email, emailIndexOptions(ctx));
		await emitEmailCreatedOrUpdated(host_id, 'email:updated', email);
		emitToTenant(host_id, 'counts:refresh');
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) audit.log({ action: 'delete', resource: 'email', resource_id: emailId, host_id, ...ctx });
	}
	return email;
}

export async function searchEmails(host_id, query, options = {}) {
	return searchCollection(host_id, 'emails', query, {
		queryBy: 'embedding',
		...options,
	});
}

export async function countEmails(host_id) {
	return Email.countDocuments({ host_id, in_trash: { $ne: true } });
}

function threadMessageMatches(ids) {
	return [
		{ message_id: { $in: ids, $type: 'string', $gt: '' } },
		{ references: { $in: ids } },
		{ in_reply_to: { $in: ids } },
	];
}

async function collectThreadEmails(query, roots, { projection, compact = false, observe } = {}) {
	const threadDocs = compact ? roots.map(compactThreadSortFields) : [...roots];
	const seenIds = new Set(roots.map((doc) => stringifyObjectId(doc._id)));
	const compactExclusions = compact ? [...seenIds] : null;
	const seenMessageIds = new Set();
	const queue = [];

	function enqueueIdentifiers(doc) {
		for (const value of [doc.message_id, ...(doc.references || []), doc.in_reply_to]) {
			const messageId = canonicalMessageId(value);
			if (!messageId || seenMessageIds.has(messageId)) continue;
			seenMessageIds.add(messageId);
			queue.push(messageId);
		}
	}

	function visit(doc) {
		const id = stringifyObjectId(doc._id);
		if (seenIds.has(id)) return;
		seenIds.add(id);
		if (compactExclusions?.length < THREAD_MESSAGE_ID_BATCH_SIZE) compactExclusions.push(id);
		threadDocs.push(compact ? compactThreadSortFields(doc) : doc);
		enqueueIdentifiers(doc);
		observe?.(doc);
	}

	for (const root of roots) {
		enqueueIdentifiers(root);
		observe?.(root);
	}
	for (let next = 0; next < queue.length;) {
		const batch = queue.slice(next, next + THREAD_MESSAGE_ID_BATCH_SIZE);
		next += batch.length;
		const linkedQuery = Email.find({
			...query,
			_id: { $nin: compactExclusions || [...seenIds] },
			$or: threadMessageMatches(batch),
		});
		if (projection) linkedQuery.select(projection);
		if (compact) {
			const cursor = linkedQuery.lean().cursor({ batchSize: THREAD_MESSAGE_ID_BATCH_SIZE });
			for await (const doc of cursor) visit(doc);
			continue;
		}
		const linked = await linkedQuery.lean();

		// Date ties retain the previous first-matching message ID priority.
		const positions = new Map(batch.map((id, index) => [id, index]));
		const firstPosition = (doc) => [doc.message_id, ...(doc.references || []), doc.in_reply_to]
			.reduce((first, id) => Math.min(first, positions.get(id) ?? Infinity), Infinity);
		for (const { doc } of linked.map((doc) => ({ doc, position: firstPosition(doc) })).sort((a, b) => a.position - b.position)) visit(doc);
	}

	return threadDocs;
}

function compactThreadSortFields({ _id, createdAt, updatedAt }) {
	return { _id, createdAt, updatedAt };
}

async function findMcpThreadIds(query, emailId, limit, reuseSnapshot) {
	const cacheKey = reuseSnapshot ? `email-thread:v4:${crypto.createHash('sha256').update(JSON.stringify([query.host_id, String(emailId)])).digest('hex')}` : null;
	const snapshot = cacheKey ? await cacheGet(cacheKey).catch(() => null) : null;
	if (snapshot) {
		// An unchanged connected component has exactly the same rows when we look up all
		// its known identifiers in one query. Compare edges as well as IDs so removing
		// a bridge or replacing a member cannot pass validation with an equal row count.
		const { orderedIds, identifiers, records } = snapshot;
		const filter = { ...query, $or: [{ _id: emailId }, ...threadMessageMatches(identifiers)] };
		const [result] = await Email.aggregate([
			{ $match: Email.findOne(filter).cast(Email) },
			{ $limit: records.length + 1 },
			{ $project: { _id: 0, row: [
				{ $toString: '$_id' }, { $ifNull: ['$message_id', ''] }, { $ifNull: ['$references', []] }, { $ifNull: ['$in_reply_to', ''] },
				{ $convert: { input: '$createdAt', to: 'long', onError: null } }, { $convert: { input: '$updatedAt', to: 'long', onError: null } },
			] } },
			{ $group: { _id: null, rows: { $push: '$row' } } },
			{ $project: { _id: 0, current: { $setEquals: ['$rows', { $literal: records }] } } },
		]);
		if (result?.current) return orderedIds;
	}

	const root = await Email.findOne({ ...query, _id: emailId }, EMAIL_THREAD_FIELDS).lean();
	if (!root) return [];
	const records = [];
	const identifiers = new Set();
	let recordsBytes = 0;
	const observe = cacheKey ? (doc) => {
		if (records.length === MAX_THREAD_SNAPSHOT_ROWS || identifiers.size > THREAD_MESSAGE_ID_BATCH_SIZE || recordsBytes > MAX_THREAD_SNAPSHOT_BYTES) return;
		const { _id, message_id = '', references = [], in_reply_to = '', createdAt, updatedAt } = doc;
		const record = [String(_id), message_id ?? '', references ?? [], in_reply_to ?? '', createdAt == null ? null : Number(createdAt), updatedAt == null ? null : Number(updatedAt)];
		recordsBytes += Buffer.byteLength(JSON.stringify(record));
		if (recordsBytes > MAX_THREAD_SNAPSHOT_BYTES) return;
		records.push(record);
		for (const value of [message_id, ...(references || []), in_reply_to]) {
			const id = canonicalMessageId(value);
			if (id) identifiers.add(id);
			if (identifiers.size > THREAD_MESSAGE_ID_BATCH_SIZE) break;
		}
	} : undefined;
	const threadDocs = await collectThreadEmails(query, [root], { projection: EMAIL_THREAD_FIELDS, compact: true, observe });
	const orderedIds = threadDocs.sort((a, b) => compareMcpEmailDates(b, a)).map(({ _id }) => _id);
	if (cacheKey && orderedIds.length > limit && orderedIds.length === records.length && identifiers.size <= THREAD_MESSAGE_ID_BATCH_SIZE) {
		const value = { orderedIds: orderedIds.map(String), identifiers: [...identifiers], records };
		if (Buffer.byteLength(JSON.stringify(value)) <= MAX_THREAD_SNAPSHOT_BYTES) await cacheSet(cacheKey, value, THREAD_SNAPSHOT_TTL_SECONDS).catch(() => {});
	}
	return orderedIds;
}

export async function getEmailThread(host_id, emailId, { order = 'asc', mcp = false, page = 1, limit = 20, reuseSnapshot = false } = {}) {
	const query = { host_id, in_trash: { $ne: true } };
	if (mcp) {
		const start = (page - 1) * limit;
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_MCP_THREAD_LIMIT) throw Object.assign(new Error('Use a positive thread page and 1–50 messages.'), { status: 400 });
		const orderedIds = await findMcpThreadIds(query, emailId, limit, reuseSnapshot);
		const end = Math.max(0, orderedIds.length - start);
		const ids = order === 'desc' ? orderedIds.slice(Math.max(0, end - limit), end).reverse() : orderedIds.slice(start, start + limit);
		const docs = ids.length ? await Email.find({ ...query, _id: { $in: ids } }, MCP_THREAD_FIELDS).lean() : [];
		const docsById = new Map(docs.map((doc) => [stringifyObjectId(doc._id), doc]));
		const emails = ids.map((id) => docsById.get(stringifyObjectId(id))).filter(Boolean);
		return { emails, page, limit, total: orderedIds.length, has_more: start + limit < orderedIds.length };
	}

	const root = await Email.findOne({ ...query, _id: emailId }).lean();
	if (!root) return [];

	const threadDocs = await collectThreadEmails(query, [root]);
	return threadDocs.sort((a, b) => {
		const delta = emailSortTime(a) - emailSortTime(b);
		return order === 'desc' ? -delta : delta;
	});
}

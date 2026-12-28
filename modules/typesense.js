import { acquireTenantWork, Tenant, withTenantWork } from './tenancy.js';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import Typesense from 'typesense';
import config, { getPlanLlmConfig } from '../config.js';
import { emitToTenant } from './socket.js';
import { cacheDelete, cacheGet, cacheSet, getMongoCoordinator } from './cache.js';
import { recordAiCall } from '../services/ai_usage_service.js';
import { normalizeLlmScope, resolveLlmKeyContext } from '../services/byo_ai_service.js';
import { plainTextFromHtml } from './html_text.js';
import { sanitizeDeep, sanitizeText } from './text_sanitize.js';
import { cleanSearchText, compactMetadata, MCP_CURSOR_MAX_CHARS, MCP_SEARCH_FIELD_CHARS, searchPreview } from '../apps/mcp/tools/search-results.js';
import { isDecisionRef, isIndexedDecision, mergeDecisionHits, searchDecisions } from './decision_search.js';
import { applyHealth } from './health_search.js';
import { SearchFilters } from './search_filters.js';
import { readSourcePassage } from './source_passage.js';
import { buildEmailExcerpt } from './email_display.js';
import { createLogger } from './logger.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { IndexCleanup } from '../model/index_cleanup.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { CrawlState } from '../model/crawl_state.js';
import { Email } from '../model/email.js';
import { ObsidianFile } from '../model/obsidian_file.js';

const log = createLogger('typesense');

let client;

const _ts_exlude_default = 'embedding';
const _chunk_size = 3000;
const _chunk_overlap = 200;
const _chunk_step = _chunk_size - _chunk_overlap;

// Single shared collection for all tenants' conversation history.
// Isolation is enforced via the conversation model_id, which encodes host + user.
// Deliberately NOT prefixed: Typesense supports a single conversation store.
const CONVERSATION_STORE_COLLECTION = 'conversation_store';

// Per-product collection prefix (default 'st') so streamient, mailtwine, and
// managani can share one Typesense cluster without colliding on `${type}_${host_id}`.
export function buildCollectionName(type, host_id) {
	const prefix = config.typesense.collectionPrefix || '';
	return `${prefix ? `${prefix}_` : ''}${type}_${host_id}`;
}
// Default Typesense conversation model per provider, used when falling back to a
// provider the tenant has a key for (the configured model may be provider-specific).
const TS_CONVERSATION_FALLBACK_MODELS = { openai: config.llm.openaiModel, google: config.llm.googleModel };
const MISSING_IMPORT_RESULT_ERROR = 'Typesense import returned no result for this document';

const _chunk_fields = {
	notes: ['text_content'],
	memory: ['content'],
	urls: ['text_content'],
	emails: ['text_content', 'attachment_text_content'],
	pages: ['text_content'],
	vault_files: ['text_content'],
};
const _trash_filtered_types = new Set(['notes', 'memory', 'urls', 'emails', 'vault_files']);
const _trash_query_by = {
	notes: 'title',
	memory: 'title',
	urls: 'title',
	emails: 'subject',
};
// Mongo-backed types use record claims. Pages use per-crawl claims instead.
const INDEXED_TYPE_MODELS = {
	notes: Note,
	memory: Memory,
	urls: Url,
	emails: Email,
	vault_files: ObsidianFile,
};
const TYPESENSE_MAX_PAGE_SIZE = 250;
const ensuredCollectionHosts = new Map();
const SEARCH_COLLECTION_TTL_MS = 30_000;
const COLLECTION_SETUP_CONCURRENCY = 3;
const MCP_FIRST_PAGE_PREFETCH_LIMIT = 3;
const collectionSetupPromises = new Map();
const collectionSetupGenerations = new Map();

function chunkMetadataFields() {
	return [
		{ name: 'source_id', type: 'string', facet: true },
		{ name: 'chunk_index', type: 'int32', optional: true },
		{ name: 'chunk_count', type: 'int32', optional: true },
		{ name: 'claim', type: 'string', optional: true },
	];
}

function resolveExcludeFields(excludeFields, type) {
	if (excludeFields && typeof excludeFields === 'object' && !Array.isArray(excludeFields)) {
		return excludeFields[type] || excludeFields.default || _ts_exlude_default;
	}
	return excludeFields || _ts_exlude_default;
}

function resolveIncludeFields(includeFields, type) {
	if (includeFields && typeof includeFields === 'object' && !Array.isArray(includeFields)) {
		return includeFields[type] || includeFields.default || '';
	}
	return includeFields || '';
}

export function getConversationModelId(hostId, userId, llmScope = 'global') {
	const base = `convo-${hostId}-${userId}`;
	return normalizeLlmScope(llmScope) === 'email' ? `${base}-email` : base;
}

// Typesense generates conversation IDs as UUID v4 (`sole::uuid4().str()`).
// Reject anything else before it reaches a filter so cross-tenant reads and
// deletes fail closed instead of being widened by injected filter syntax.
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertValidConversationId(conversationId) {
	if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) {
		throw Object.assign(new Error('Invalid conversation ID'), { status: 400, code: 'invalid_conversation_id' });
	}
	return conversationId;
}

const _token_separators = ['+', '-', '@', '.', '_', ' ', '=', '\\', ';', ',', ':', "'", '|', '&', '(', ')', '[', ']', '{', '}', '<', '>', '/', '?', '!', '#', '$', '%', '^', '*', '~', '`', '"', '\n', '\t', '\r', '\f', '\v'];

// Track conversation model signatures synced in this process lifetime.
const syncedConvoModels = new Map();

const TRANSIENT_TYPESENSE_HTTP_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const TYPESENSE_CIRCUIT_OPEN_MS = 30_000;

let typesenseCircuitOpenUntil = 0;
let lastCircuitLogAt = 0;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientTypesenseError(err) {
	if (!err) return false;
	if (TRANSIENT_TYPESENSE_HTTP_CODES.has(err.httpStatus)) return true;
	const msg = (err.message || '').toLowerCase();
	return msg.includes('econnrefused')
		|| msg.includes('etimedout')
		|| msg.includes('enotfound')
		|| msg.includes('eai_again')
		|| msg.includes('socket hang up')
		|| msg.includes('service unavailable')
		|| msg.includes('timed out');
}

function openTypesenseCircuit(err, operation) {
	typesenseCircuitOpenUntil = Date.now() + TYPESENSE_CIRCUIT_OPEN_MS;
	log.warn({ operation, err, open_seconds: TYPESENSE_CIRCUIT_OPEN_MS / 1000 }, 'Typesense circuit open');
}

function isTypesenseCircuitOpen() {
	return Date.now() < typesenseCircuitOpenUntil;
}

function logCircuitSkip(operation) {
	const now = Date.now();
	if (now - lastCircuitLogAt < 10000) return;
	lastCircuitLogAt = now;
	const remaining = Math.max(Math.ceil((typesenseCircuitOpenUntil - now) / 1000), 0);
	log.warn({ operation, remaining_seconds: remaining }, 'Typesense operation skipped; circuit open');
}

/**
 * Run a Typesense operation with short transient retries and graceful fallback.
 * The SDK also handles node retries and health-checking. `fallback` may be a
 * value (returned on error), a
 * function (called with the error), or omitted (the error is re-thrown).
 */
async function withTypesenseResilience(operation, fn, options = {}) {
	const {
		maxAttempts = 3,
		fallback,
	} = options;

	if (isTypesenseCircuitOpen()) {
		logCircuitSkip(operation);
		if (typeof fallback === 'function') return fallback();
		if (fallback !== undefined) return fallback;
		const err = new Error(`Typesense circuit open for ${operation}`);
		err.code = 'TS_CIRCUIT_OPEN';
		throw err;
	}

	let lastErr;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			const transient = isTransientTypesenseError(err);
			const canRetry = transient && attempt < maxAttempts;
			if (!canRetry) break;
			const waitMs = Math.min(2000, 200 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 150);
			log.warn({ operation, attempt, wait_ms: waitMs, err }, 'Typesense operation retrying');
			await sleep(waitMs);
		}
	}

	if (isTransientTypesenseError(lastErr)) {
		openTypesenseCircuit(lastErr, operation);
	}

	if (typeof fallback === 'function') return fallback(lastErr);
	if (fallback !== undefined) return fallback;
	throw lastErr;
}

function getConversationModelSyncKey(modelId) {
	return `conversation-model-sync:${modelId}`;
}

function buildConversationModelSignature(modelName, apiKey, maxBytes = 102400) {
	const keyHash = createHash('sha256').update(apiKey || '').digest('hex');
	return JSON.stringify({ modelName, keyHash, maxBytes });
}

async function getStoredConversationModelSignature(modelId) {
	try {
		return await cacheGet(getConversationModelSyncKey(modelId), { l1: false });
	} catch {
		return null;
	}
}

async function setStoredConversationModelSignature(modelId, signature) {
	try {
		await cacheSet(getConversationModelSyncKey(modelId), signature, 86400);
	} catch {
		// ignore cache failures
	}
}

export function getTypesenseClient() {
	if (!client) {
		client = new Typesense.Client(config.typesense);
	}
	return client;
}

function chunkString(text) {
	if (!text) return [''];
	if (text.length <= _chunk_size) return [typeof text === 'string' ? text : text.join('')];

	const chunks = [];
	for (let i = 0; i < text.length; i += _chunk_step) {
		const part = text.slice(i, i + _chunk_size);
		chunks.push(typeof part === 'string' ? part : part.join(''));
		if (i + _chunk_size >= text.length) break;
	}
	return chunks;
}

export function mergeIndexedTextChunks(chunks = []) {
	const { text_content, index_complete } = selectPagePublication(chunks);
	return { text_content, index_complete };
}

function selectPagePublication(chunks) {
	// Never fill gaps with text or metadata from a different crawl.
	const groups = Map.groupBy(chunks, (chunk) => chunk.claim || chunk.crawled_at);
	const pages = [...groups.values()].map(mergePagePublication);
	pages.sort((a, b) => b.index_complete - a.index_complete || (b.anchor.chunk_index === 0) - (a.anchor.chunk_index === 0) || (b.anchor.crawled_at || 0) - (a.anchor.crawled_at || 0) || (b.anchor.claim || '').localeCompare(a.anchor.claim || ''));
	return pages[0] || { text_content: '', index_complete: false };
}

function validPageChunk(chunk, anchor, index) {
	if (chunk?.chunk_index !== index || chunk.chunk_count !== anchor.chunk_count || chunk.total_chars !== anchor.total_chars || chunk.claim !== anchor.claim || chunk.crawled_at !== anchor.crawled_at || typeof chunk.text_content !== 'string') return false;
	if (!Number.isSafeInteger(anchor.total_chars)) return true;
	const remaining = anchor.total_chars - index * _chunk_step;
	if (index + 1 === anchor.chunk_count && remaining > _chunk_size) return false;
	return Array.from(chunk.text_content).length === Math.min(_chunk_size, remaining);
}

function mergePagePublication(chunks) {
	const byIndex = new Map();
	for (const chunk of chunks) {
		const index = Number.isInteger(chunk?.chunk_index) ? chunk.chunk_index : 0;
		if (!byIndex.has(index)) byIndex.set(index, chunk);
	}

	const ordered = [...byIndex.entries()].sort(([left], [right]) => left - right);
	const anchor = ordered[0][1];

	const legacy = anchor.chunk_index === undefined && anchor.chunk_count === undefined && !anchor.claim;
	const indexComplete = legacy ? ordered.length === 1 && typeof anchor.text_content === 'string' : ordered.length === anchor.chunk_count && ordered.every(([, chunk], index) => validPageChunk(chunk, anchor, index));
	let textContent = '';
	let previousIndex = null;

	for (const [index, chunk] of ordered) {
		const text = String(chunk?.text_content || '');
		if (previousIndex === null) {
			textContent = text;
		} else if (index === previousIndex + 1) {
			textContent += Number.isInteger(chunk.total_chars) ? Array.from(text).slice(_chunk_overlap).join('') : text.slice(_chunk_overlap);
		} else {
			textContent += `${textContent ? '\n\n' : ''}${text}`;
		}
		previousIndex = index;
	}

	return { anchor, text_content: textContent, index_complete: indexComplete };
}

function claimChunkId(sourceId, index, token) {
	if (!token) return index === 0 ? sourceId : `${sourceId}_chunk_${index}`;
	return index === 0 ? `${sourceId}_${token}` : `${sourceId}_${token}_chunk_${index}`;
}

function chunkTypesenseDoc(type, doc, token) {
	const fields = _chunk_fields[type];
	// Strip control/separator chars so they never reach the Typesense index
	// (and thus never reach search results / MCP clients).
	if (!fields?.length) return [sanitizeDeep(doc)];

	const sourceId = doc.source_id || doc.id;
	const chunkSpecs = [];
	for (const field of fields) {
		const value = String(doc[field] || '');
		if (!value && fields.length > 1) continue;
		// Pages read the sanitized index. Other range reads use the original Mongo text.
		const text = type === 'pages' ? sanitizeText(value) : value;
		const attachment = field === 'attachment_text_content';
		const characters = /[\uD800-\uDBFF]/.test(text) ? Array.from(text) : text;
		for (const [index, chunk] of chunkString(characters).entries()) {
			// Email chunk_index includes body chunks. Attachment offsets must start at zero.
			chunkSpecs.push({ field, chunk, total_chars: characters.length, ...(attachment ? { attachment_offset: index * _chunk_step } : {}) });
		}
	}

	if (!chunkSpecs.length) chunkSpecs.push({ field: fields[0], chunk: '' });

	return chunkSpecs.map(({ field, chunk, ...range }, index) => {
		const chunkDoc = {
			...doc,
			id: claimChunkId(sourceId, index, token),
			source_id: sourceId,
			chunk_index: index,
			chunk_count: chunkSpecs.length,
			...range,
			...(token ? { claim: token } : {}),
		};

		for (const name of fields) {
			chunkDoc[name] = field === name ? chunk : '';
		}

		return sanitizeDeep(chunkDoc);
	});
}

function applySourceIdToHit(hit) {
	if (!hit?.document?.source_id) return hit;
	return {
		...hit,
		document: {
			...hit.document,
			id: hit.document.source_id,
		},
	};
}

export function normalizeGroupedSearchResult(result) {
	if (!result?.grouped_hits) return result;

	return {
		...result,
		hits: result.grouped_hits
			.map((group) => group?.hits?.[0])
			.filter(Boolean)
			.map(applySourceIdToHit),
	};
}

/**
 * Collapse chunked documents (same source_id) to one hit per source, preserving
 * rank order. Replaces Typesense group_by — content is indexed in 3000-char
 * chunks sharing a source_id, and we only need unique results per source.
 * Returns the document id mapped to source_id (matching the old grouped path).
 */
function dedupeHitsBySourceId(result, limit) {
	if (!result?.hits) return result;
	const seen = new Set();
	const hits = [];
	for (const hit of result.hits) {
		const key = hit?.document?.source_id || hit?.document?.id;
		if (key) {
			if (seen.has(key)) continue;
			seen.add(key);
		}
		hits.push(applySourceIdToHit(hit));
		if (limit && hits.length >= limit) break;
	}
	return { ...result, hits };
}

function isMissingSourceIdError(err) {
	return err?.httpStatus === 400 && (err.message || '').includes('source_id');
}

function withoutGrouping(params) {
	const retry = { ...params };
	delete retry.group_by;
	delete retry.group_limit;
	delete retry.group_missing_values;
	return retry;
}

function includeSourceIdField(includeFields) {
	if (!includeFields) return includeFields;
	const fields = includeFields.split(',').map((field) => field.trim()).filter(Boolean);
	if (!fields.includes('source_id')) fields.push('source_id');
	return fields.join(',');
}

function exactFilterValue(value) {
	return SearchFilters.exact(value);
}

function hasTrashFilter(filterBy) {
	return typeof filterBy === 'string' && /\bin_trash\s*[:=]/.test(filterBy);
}

function combineFilters(...filters) {
	return filters.filter(Boolean).join(' && ');
}

function healthFilter(type) {
	return type === 'memory' || type === 'notes' ? 'health_merged:!=true' : '';
}

// Keep lexical matches across index restarts. Only Mongo may supply the verified answer.
function excludeIndexedAnswer(type, search) {
	if (!healthFilter(type)) return;
	search.exclude_fields = [search.exclude_fields, 'health_answer'].filter(Boolean).join(',');
	if (search.highlight_fields !== 'none' && (search.highlight_fields || search.query_by?.includes('health_answer'))) search.highlight_fields = QUICK_SEARCH_FIELDS[type].highlight_fields;
}

// An undo can commit while Typesense is offline. Exclude pending sources before
// ranking or generating answers, even when the old chunks are still searchable.
async function activeTrashFilter(hostId, types) {
	let exclude = '';
	if (types.includes('notes')) {
		// Read receipts second so a concurrent purge cannot slip between the two checks.
		const pending = await Note.distinct('_id', { host_id: hostId, in_trash: true, is_indexed: false });
		const purged = await TrashCleanup.distinct('source_id', { host_id: hostId, type: 'notes' });
		if (pending.length || purged.length) exclude = `source_id:!=[${pending.concat(purged).map(exactFilterValue).join(',')}]`;
	}
	return (type, filterBy = '') => {
		if (!_trash_filtered_types.has(type)) return filterBy;
		return combineFilters(filterBy, hasTrashFilter(filterBy) ? '' : 'in_trash:=false', type === 'notes' && exclude);
	};
}

function unixSeconds(value) {
	if (!value) return 0;
	const time = new Date(value).getTime();
	return Number.isFinite(time) ? Math.floor(time / 1000) : 0;
}

function trashFields(doc = {}) {
	const fields = { in_trash: Boolean(doc.in_trash) };
	const trashedAt = unixSeconds(doc.trashed_at);
	if (trashedAt) fields.trashed_at = trashedAt;
	return fields;
}

function canonicalEmailMessageId(value) {
	const raw = String(value || '').trim();
	if (!raw) return '';
	return raw.replace(/^<+|>+$/g, '').trim().toLowerCase();
}

function emailThreadIdentifiers(doc = {}) {
	const ids = [];
	const add = (value) => {
		const id = canonicalEmailMessageId(value);
		if (id && !ids.includes(id)) ids.push(id);
	};
	add(doc.message_id);
	for (const ref of doc.references || []) add(ref);
	add(doc.in_reply_to);
	if (!ids.length) ids.push(String(doc._id || doc.id || ''));
	return ids.filter(Boolean);
}

function emailThreadKey(doc = {}) {
	const references = (doc.references || []).map(canonicalEmailMessageId).filter(Boolean);
	return references[0]
		|| canonicalEmailMessageId(doc.in_reply_to)
		|| canonicalEmailMessageId(doc.message_id)
		|| String(doc._id || doc.id || '');
}

function pathTitle(value) {
	const normalized = String(value || '').replace(/\\/g, '/');
	const name = normalized.split('/').at(-1) || normalized;
	return name.replace(/\.[^.]+$/, '') || 'Untitled';
}

function normalizeEmailAddressValue(value) {
	const text = String(value || '').trim();
	if (!text) return '';
	const bracketMatch = text.match(/<([^<>]+)>/);
	const address = bracketMatch ? bracketMatch[1] : text;
	const emailMatch = address.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
	return String(emailMatch ? emailMatch[0] : address).trim().toLowerCase();
}

function normalizeEmailAddressList(value) {
	return [...new Set((Array.isArray(value) ? value : [value]).map(normalizeEmailAddressValue).filter(Boolean))];
}

/**
 * Collection schemas by type. Host ID is appended at runtime.
 */

/**
 * Transform a Mongoose / raw MongoDB document into a Typesense document.
 */
export function toTypesenseDoc(type, doc) {
	const base = {
		id: (doc._id || doc.id).toString(),
		project_id: doc.project?.toString() || '',
		created_at: Math.floor(new Date(doc.createdAt || Date.now()).getTime() / 1000),
		updated_at: Math.floor(new Date(doc.updatedAt || Date.now()).getTime() / 1000),
		...trashFields(doc),
	};

	switch (type) {
		case 'notes':
			return { ...base, title: doc.title || '', text_content: doc.text_content || plainTextFromHtml(doc.content), tags: doc.tags || [] };
		case 'memory':
			return { ...base, title: doc.title || '', content: doc.content || '', tags: doc.tags || [], source: doc.source || '' };
		case 'urls':
			return { ...base, url: doc.url || '', title: doc.title || '', description: doc.description || '', text_content: doc.text_content || '', tags: doc.tags || [] };
		case 'vault_files':
			return { ...base, title: pathTitle(doc.path), path: doc.path || '', kind: doc.kind || 'other', mime_type: doc.mime_type || 'application/octet-stream', size: Number(doc.size || 0), connection_id: doc.connection?.toString?.() || '', text_content: doc.text_content || '' };
			case 'emails':
				const fromEmails = normalizeEmailAddressList(doc.from);
				const toEmails = normalizeEmailAddressList(doc.to);
				const ccEmails = normalizeEmailAddressList(doc.cc);
				const bccEmails = normalizeEmailAddressList(doc.bcc);
				return {
					...base,
					subject: doc.subject || '',
					text_content: doc.text_content || '',
					attachment_text_content: doc.attachment_text_content || '',
					from: doc.from || [],
					to: doc.to || [],
					cc: doc.cc || [],
					bcc: doc.bcc || [],
					from_emails: fromEmails,
					to_emails: toEmails,
					cc_emails: ccEmails,
					bcc_emails: bccEmails,
					participant_emails: [...new Set([...fromEmails, ...toEmails, ...ccEmails, ...bccEmails])],
					mailbox: doc.mailbox || 'inbox',
					labels: doc.labels || [],
					message_id: doc.message_id || '',
					references: doc.references || [],
					in_reply_to: doc.in_reply_to || '',
					thread_key: emailThreadKey(doc),
					thread_identifiers: emailThreadIdentifiers(doc),
					excerpt: buildEmailExcerpt(doc),
				};
		default:
			return base;
	}
}

export function toTypesenseDocs(type, doc, token) {
	return chunkTypesenseDoc(type, toTypesenseDoc(type, doc), token);
}
const schemas = {
	notes: (host_id) => ({
		name: buildCollectionName('notes', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'health_merged', type: 'bool', optional: true },
			{ name: 'health_answer', type: 'string', optional: true },
			{ name: 'title', type: 'string' },
			{ name: 'text_content', type: 'string' },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			{ name: 'project_id', type: 'string', facet: true },
			{ name: 'tags', type: 'string[]', facet: true, optional: true },
			{ name: 'in_trash', type: 'bool', facet: true, optional: true },
			{ name: 'trashed_at', type: 'int64', optional: true },
			{ name: 'created_at', type: 'int64' },
			{ name: 'updated_at', type: 'int64' },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['title', 'text_content'],
					model_config: {
						model_name: 'ts/multilingual-e5-small',
					},
				},
			},
		],
		default_sorting_field: 'updated_at',
		token_separators: _token_separators,
	}),
	
	memory: (host_id) => ({
		name: buildCollectionName('memory', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'health_merged', type: 'bool', optional: true },
			{ name: 'health_answer', type: 'string', optional: true },
			{ name: 'title', type: 'string' },
			{ name: 'content', type: 'string' },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			{ name: 'project_id', type: 'string', facet: true },
			{ name: 'tags', type: 'string[]', facet: true, optional: true },
			{ name: 'source', type: 'string', optional: true },
			{ name: 'in_trash', type: 'bool', facet: true, optional: true },
			{ name: 'trashed_at', type: 'int64', optional: true },
			{ name: 'created_at', type: 'int64' },
			{ name: 'updated_at', type: 'int64' },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['title', 'content'],
					model_config: {
						model_name: 'ts/multilingual-e5-small',
					},
				},
			},
		],
		default_sorting_field: 'updated_at',
		token_separators: _token_separators,
	}),
	
	urls: (host_id) => ({
		name: buildCollectionName('urls', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'url', type: 'string' },
			{ name: 'title', type: 'string' },
			{ name: 'description', type: 'string', optional: true },
			{ name: 'text_content', type: 'string', optional: true },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			{ name: 'tags', type: 'string[]', facet: true, optional: true },
			{ name: 'project_id', type: 'string', facet: true },
			{ name: 'in_trash', type: 'bool', facet: true, optional: true },
			{ name: 'trashed_at', type: 'int64', optional: true },
			{ name: 'created_at', type: 'int64' },
			{ name: 'updated_at', type: 'int64' },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['title', 'description', 'text_content'],
					model_config: {
						model_name: 'ts/multilingual-e5-small',
					},
				},
			},
		],
		default_sorting_field: 'updated_at',
		token_separators: _token_separators,
	}),

	emails: (host_id) => ({
		name: buildCollectionName('emails', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'subject', type: 'string', optional: true },
			{ name: 'text_content', type: 'string', optional: true },
			{ name: 'attachment_text_content', type: 'string', optional: true },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			{ name: 'attachment_offset', type: 'int32', optional: true, index: false },
				{ name: 'from', type: 'string[]', optional: true },
				{ name: 'to', type: 'string[]', optional: true },
				{ name: 'cc', type: 'string[]', optional: true },
				{ name: 'bcc', type: 'string[]', optional: true },
				{ name: 'from_emails', type: 'string[]', facet: true, optional: true },
				{ name: 'to_emails', type: 'string[]', facet: true, optional: true },
				{ name: 'cc_emails', type: 'string[]', facet: true, optional: true },
				{ name: 'bcc_emails', type: 'string[]', facet: true, optional: true },
				{ name: 'participant_emails', type: 'string[]', facet: true, optional: true },
				{ name: 'mailbox', type: 'string', facet: true, optional: true },
				{ name: 'labels', type: 'string[]', facet: true, optional: true },
				{ name: 'message_id', type: 'string', optional: true },
				{ name: 'references', type: 'string[]', optional: true },
				{ name: 'in_reply_to', type: 'string', optional: true },
				{ name: 'thread_key', type: 'string', facet: true, optional: true },
				{ name: 'thread_identifiers', type: 'string[]', facet: true, optional: true },
				{ name: 'excerpt', type: 'string', optional: true },
				{ name: 'in_trash', type: 'bool', facet: true, optional: true },
				{ name: 'trashed_at', type: 'int64', optional: true },
				{ name: 'project_id', type: 'string', facet: true },
				{ name: 'created_at', type: 'int64' },
				{ name: 'updated_at', type: 'int64' },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['subject', 'text_content', 'attachment_text_content', 'from', 'to', 'cc', 'bcc'],
					model_config: {
						model_name: 'ts/multilingual-e5-small',
					},
				},
			},
		],
		default_sorting_field: 'updated_at',
		token_separators: _token_separators,
	}),
	
	pages: (host_id) => ({
		name: buildCollectionName('pages', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'url', type: 'string' },
			{ name: 'parent_url_id', type: 'string', facet: true },
			{ name: 'title', type: 'string' },
			{ name: 'text_content', type: 'string' },
			{ name: 'project_id', type: 'string', facet: true },
			{ name: 'crawled_at', type: 'int64' },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['title', 'text_content'],
					model_config: {
						model_name: 'ts/multilingual-e5-small',
					},
				},
			},
		],
		default_sorting_field: 'crawled_at',
		token_separators: _token_separators,
	}),

	vault_files: (host_id) => ({
		name: buildCollectionName('vault_files', host_id),
		enable_nested_fields: true,
		fields: [
			{ name: 'title', type: 'string' },
			{ name: 'path', type: 'string' },
			{ name: 'kind', type: 'string', facet: true },
			{ name: 'mime_type', type: 'string', facet: true },
			{ name: 'size', type: 'int64' },
			{ name: 'connection_id', type: 'string', facet: true },
			{ name: 'text_content', type: 'string' },
			{ name: 'project_id', type: 'string', facet: true },
			{ name: 'in_trash', type: 'bool', facet: true, optional: true },
			{ name: 'trashed_at', type: 'int64', optional: true },
			{ name: 'created_at', type: 'int64' },
			{ name: 'updated_at', type: 'int64' },
			{ name: 'total_chars', type: 'int32', optional: true, index: false },
			...chunkMetadataFields(),
			{
				name: 'embedding',
				type: 'float[]',
				num_dim: 384,
				embed: {
					from: ['title', 'path', 'text_content'],
					model_config: { model_name: 'ts/multilingual-e5-small' },
				},
			},
		],
		default_sorting_field: 'updated_at',
		token_separators: _token_separators,
	}),
};

/**
 * Ensure search collections exist for a given host.
 */
export async function ensureCollections(host_id, { maxAge = 0, types } = {}) {
	const generation = collectionSetupGenerations.get(host_id);
	const requested = types || Object.keys(schemas);
	const stale = (type) => {
		const checked = ensuredCollectionHosts.get(host_id)?.get(type);
		return checked === undefined || (maxAge > 0 && Date.now() - checked >= maxAge);
	};
	let setup = collectionSetupPromises.get(host_id);
	if (!setup) {
		const pending = maxAge ? requested.filter(stale) : requested;
		if (!pending.length) return;
		setup = setupCollections(host_id, generation, types ? pending : undefined);
		collectionSetupPromises.set(host_id, setup);
	}
	try { await setup; } finally { if (collectionSetupPromises.get(host_id) === setup) collectionSetupPromises.delete(host_id); }
	// A concurrent call may have ensured a different subset or started a rebuild.
	if (collectionSetupGenerations.get(host_id) !== generation || requested.some(stale)) return ensureCollections(host_id, { maxAge, types });
}

async function setupCollections(host_id, generation, types) {
	const cached = ensuredCollectionHosts.get(host_id) || new Map();
	const requested = types || Object.keys(schemas);
	// Scoped searches must never enumerate the cluster, including on TTL expiry.
	if (!types && requested.every((type) => cached.has(type))) {
		const collections = await getTypesenseClient().collections().retrieve();
		if (collectionSetupGenerations.get(host_id) !== generation) return;
		if (requested.every((type) => collections.some((collection) => collection.name === buildCollectionName(type, host_id)))) {
			for (const type of requested) cached.set(type, Date.now());
			return;
		}
		ensuredCollectionHosts.delete(host_id);
	}
	const releaseAccountWork = await acquireTenantWork(host_id);
	try {
		const ts = getTypesenseClient();
		const setup = async (type) => {
			const schema = schemas[type](host_id);
			try {
				const existing = await ts.collections(schema.name).retrieve();
				const existingFields = new Set((existing.fields || []).map((field) => field.name));
				const missingFields = schema.fields.filter((field) => !existingFields.has(field.name));
				// Older, populated collections have one document per source and no source_id.
				if (existing.num_documents) {
					for (const field of missingFields) {
						if (field.name === 'source_id' || field.name === 'embedding') field.optional = true;
					}
				}
				if (missingFields.length) {
					await ts.collections(schema.name).update({ fields: missingFields });
					log.info({ collection: schema.name }, 'Updated Typesense collection fields');
				}
			} catch (err) {
				if (err.httpStatus === 404) {
					try {
						await ts.collections().create(schema);
						log.info({ collection: schema.name }, 'Created Typesense collection');
					} catch (createErr) {
						if (createErr.httpStatus === 409) {
							// Another instance created it first — safe to ignore
						} else {
							throw createErr;
						}
					}
				} else {
					throw err;
				}
			}
		};
		// Drain in-flight work before releasing the tenant lock, including after a failure.
		for (let i = 0; i < requested.length; i += COLLECTION_SETUP_CONCURRENCY) {
			const results = await Promise.allSettled(requested.slice(i, i + COLLECTION_SETUP_CONCURRENCY).map(setup));
			const failure = results.find((result) => result.status === 'rejected');
			if (failure) throw failure.reason;
		}
		if (collectionSetupGenerations.get(host_id) === generation) {
			for (const type of requested) cached.set(type, Date.now());
			ensuredCollectionHosts.set(host_id, cached);
		}
	} finally { await releaseAccountWork(); }
}

/**
 * Index a document into a collection.
 * If doc looks like a raw Mongoose document (has _id but no id), it is
 * transformed automatically via toTypesenseDoc.
 */
/**
 * Build the Typesense chunk documents to upsert for a single source document.
 *
 * A raw Mongo/Mongoose document still has `_id` (and a hydrated Mongoose doc
 * also exposes an `id` virtual), so it must go through toTypesenseDoc to map
 * fields like `project` -> `project_id`. Only treat the input as an
 * already-transformed Typesense doc (chunk it directly) when it has a string
 * `id` and no `_id` — otherwise transform it. Skipping the transform would
 * drop `project_id`, which silently breaks project-scoped counts/filters.
 */
export function toIndexDocs(type, doc, token) {
	return doc.id && !doc._id ? chunkTypesenseDoc(type, doc, token) : toTypesenseDocs(type, doc, token);
}

function sourceIdForIndexDocs(type, doc) {
	const tsDocs = toIndexDocs(type, doc);
	return {
		sourceId: tsDocs[0]?.source_id || tsDocs[0]?.id,
		docs: tsDocs,
	};
}

function summarizeSourceImportResults(sourceEntries, results) {
	const expectedCounts = new Map();
	const successCounts = new Map();
	const failures = new Map();

	for (const entry of sourceEntries) {
		expectedCounts.set(entry.sourceId, (expectedCounts.get(entry.sourceId) || 0) + 1);
	}

	for (let i = 0; i < sourceEntries.length; i++) {
		const entry = sourceEntries[i];
		const result = results?.[i];
		if (result?.success) {
			successCounts.set(entry.sourceId, (successCounts.get(entry.sourceId) || 0) + 1);
		} else {
			failures.set(entry.sourceId, result?.error || MISSING_IMPORT_RESULT_ERROR);
		}
	}

	return [...expectedCounts.keys()].map((sourceId) => {
		const success = (successCounts.get(sourceId) || 0) === expectedCounts.get(sourceId) && !failures.has(sourceId);
		return {
			id: sourceId,
			success,
			error: success ? null : failures.get(sourceId),
		};
	});
}

function summarizeImportError(err) {
	if (!err) return null;
	return {
		name: err.name,
		message: err.message,
		httpStatus: err.httpStatus,
		code: err.code,
	};
}

function summarizeImportResultErrors(results) {
	return [...new Set(
		results
			.filter((result) => !result?.success)
			.map((result) => result?.error || MISSING_IMPORT_RESULT_ERROR),
	)].slice(0, 5).join(' | ');
}

/**
 * Bulk-index source documents into a collection.
 * Raw Mongo/Mongoose docs are transformed and chunked first; the return value
 * reports success per source document, not per chunk.
 *
 * Mongo-backed types (notes/memory/urls/emails/vault_files) go through the
 * shared claim/version-conditional protocol so a stale or concurrent publisher
 * can never erase a newer publisher's claim-unique chunks or mark a concurrent
 * edit indexed. Non-Mongo types (e.g. crawler pages) keep the legacy path.
 */
export async function bulkIndexDocuments(host_id, type, docs, options = {}) {
	const model = options.model || INDEXED_TYPE_MODELS[type];
	if (model) return publishClaimedDocuments(host_id, type, model, docs, options);

	const sourceDocs = (Array.isArray(docs) ? docs : [docs]).filter(Boolean);
	if (!sourceDocs.length) return [];

	const sourceEntries = [];
	const sourceIds = [];

	for (const sourceDoc of sourceDocs) {
		const { sourceId, docs: tsDocs } = sourceIdForIndexDocs(type, sourceDoc);
		if (!sourceId || !tsDocs.length) continue;
		sourceIds.push(sourceId);
		for (const tsDoc of tsDocs) {
			sourceEntries.push({ sourceId, doc: tsDoc });
		}
	}

	if (!sourceEntries.length) return [];
	if (options.removeExisting !== false) {
		await removeDocumentsBySourceIds(host_id, type, sourceIds);
	}

	const results = await importDocuments(host_id, type, sourceEntries.map((entry) => entry.doc), options.action || 'upsert');
	return summarizeSourceImportResults(sourceEntries, results);
}

export async function indexDocument(host_id, type, doc, options = {}) {
	return bulkIndexDocuments(host_id, type, [doc], options).then((results) => results[0] || null);
}

// Persist revisions with the account so a cache outage cannot revive an old
// cursor. Imports piggyback the update on the existing tenant lease release.
export function invalidateMcpCursors(hostId, session) {
	return Tenant.updateOne({ host_id: hostId }, { $set: { index_revision: randomUUID() } }, { timestamps: false, ...(session ? { session } : {}) });
}

/**
 * Batch-import documents into a collection.
 * Uses Typesense's import endpoint which is optimised for bulk operations.
 * Returns the array of per-document result objects.
 */
export async function importDocuments(host_id, type, docs, action = 'upsert') {
	const releaseAccountWork = await acquireTenantWork(host_id);
	let indexChanged = false;
	try {
		const ts = getTypesenseClient();
		const collectionName = buildCollectionName(type, host_id);
		let results;
		try {
			results = await withTypesenseResilience(
				`import ${collectionName}`,
				() => ts.collections(collectionName).documents().import(docs, { action, dirty_values: 'coerce_or_drop' }),
			);
		} catch (err) {
			if (!Array.isArray(err.importResults) || !err.importResults.length) {
				const error = err?.message || 'Typesense import failed';
				log.error({ errorInfo: summarizeImportError(err), docCount: docs.length, collection: collectionName }, 'Streamient indexer: import failed');
				return docs.map(() => ({ success: false, error }));
			}
			results = err.importResults;
			const failedCount = results.filter((result) => !result?.success).length;
			log.error({ errorInfo: summarizeImportError(err), docCount: docs.length, importResultCount: results.length, failedCount, errorSummary: summarizeImportResultErrors(results), collection: collectionName }, 'Streamient indexer: import returned partial failures');
		}
		indexChanged = results?.some((result) => result?.success);
		return results;
	} finally { await releaseAccountWork({ indexChanged }); }
}

/**
 * Remove a document's stale chunks from a collection without ever touching a
 * newer publisher's claim-unique chunks. When `options.claim` is provided, only
 * chunks stamped with that claim token are removed; otherwise only legacy
 * claim-less deterministic chunks (pre-claim publications) are enumerated and
 * removed by their exact IDs.
 */
export async function removeDocument(host_id, type, docId, options = {}) {
	const sourceId = String(docId);
	if (!sourceId) return null;
	if (options.claim) {
		await ensureCollections(host_id);
		await removeDocumentsBySourceIds(host_id, type, [sourceId], { claim: options.claim });
	} else {
		await removeLegacyClaimlessChunks(host_id, type, [sourceId]).catch((err) => log.warn({ err, sourceId, type, host_id }, 'Legacy claim-less chunk cleanup skipped'));
	}
	return null;
}

// Typesense sends filter_by in the URL. Leave room for the collection path
// and the other query parameters under an 8 KiB request-line limit.
const INDEX_CLEANUP_BATCH_SIZE = 75;
const INDEX_FILTER_BYTE_LIMIT = 7000;

function* exactIdFilters(ids, prefix) {
	const base = encodeURIComponent(prefix + ']').length;
	let size = base;
	let values = [];
	for (const id of ids) {
		const value = exactFilterValue(id);
		const bytes = encodeURIComponent(value).length;
		if (base + bytes > INDEX_FILTER_BYTE_LIMIT) throw new RangeError('Typesense ID exceeds filter size limit');
		if (values.length === INDEX_CLEANUP_BATCH_SIZE || (values.length && size + bytes + 3 > INDEX_FILTER_BYTE_LIMIT)) {
			yield prefix + values.join(',') + ']';
			values = [];
			size = base;
		}
		size += bytes + (values.length ? 3 : 0); // Encoded comma is %2C.
		values.push(value);
	}
	if (values.length) yield prefix + values.join(',') + ']';
}

// Exact snapshots can contain arbitrarily many claim-specific page chunks.
export async function removeDocumentsByIds(host_id, type, ids, options = {}) {
	const safeIds = new Set((ids || []).map((id) => String(id)).filter(Boolean));
	let total = null;
	for (const filter of exactIdFilters(safeIds, 'id:=[')) {
		const result = await removeDocumentsByFilter(host_id, type, filter, { batch_size: 250, ...options });
		if (result) total = { num_deleted: (total?.num_deleted || 0) + (result.num_deleted || 0) };
	}
	return total;
}

/**
 * Remove legacy deterministic chunks (pre-claim publications with no `claim`
 * field) for a source. Enumerates exactly which chunks are claim-less, then
 * deletes only those IDs — never an unqualified source_id delete, which could
 * erase a newer publisher's claim-unique chunks that happened to be indexed in
 * between a first claim and this cleanup.
 */
async function removeLegacyClaimlessChunks(host_id, type, sourceIds) {
	const ts = getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	for (let i = 0; i < sourceIds.length; i += INDEX_CLEANUP_BATCH_SIZE) {
		const ids = sourceIds.slice(i, i + INDEX_CLEANUP_BATCH_SIZE).map(exactFilterValue).join(',');
		// Export in one request so concurrent deletion cannot shift search pages.
		const payload = await withTypesenseResilience(
			`list claimless chunks ${collectionName}`,
			() => ts.collections(collectionName).documents().export({ filter_by: `source_id:=[${ids}] || id:=[${ids}]`, include_fields: 'id,claim' }),
		);
		const legacyIds = [];
		for (const line of String(payload || '').split('\n')) {
			if (!line.trim()) continue;
			const { id, claim } = JSON.parse(line);
			if (id && !claim) legacyIds.push(id);
		}
		await removeDocumentsByIds(host_id, type, legacyIds);
	}
}

// Each publication has a fresh UUID. Retrying these exact claims cannot
// remove a later publication, even after the original source disappears.
function deletePublicationClaims(host_id, type, source_ids, claims) {
	const filter = claims.length === 1 ? `claim:=${exactFilterValue(claims[0])}` : `claim:=[${claims.map(exactFilterValue).join(',')}]`;
	return removeDocumentsByFilter(host_id, type, `source_id:=[${source_ids.map(exactFilterValue).join(',')}] && ${filter}`, { batch_size: 250 });
}

async function discardPublications(host_id, type, rows) {
	for (let i = 0; i < rows.length; i += INDEX_CLEANUP_BATCH_SIZE) {
		const batch = rows.slice(i, i + INDEX_CLEANUP_BATCH_SIZE);
		const source_ids = batch.map((row) => row.sourceId);
		const claims = batch.map((row) => row.token);
		try {
			await deletePublicationClaims(host_id, type, source_ids, claims);
		} catch (err) {
			await IndexCleanup.create({ host_id, type, source_ids, claims });
			log.error({ err, host_id, type, count: claims.length }, 'Queued failed index cleanup');
		}
	}
}

export async function retryIndexCleanup() {
	const pending = await IndexCleanup.find({ retry_at: { $lte: new Date() } }).sort({ retry_at: 1 }).limit(10).lean();
	for (const { _id, host_id, type, source_ids, claims } of pending) {
		try {
			await deletePublicationClaims(host_id, type, source_ids, claims);
			await IndexCleanup.deleteOne({ _id, host_id });
		} catch (err) {
			await IndexCleanup.updateOne({ _id, host_id }, { $set: { retry_at: new Date(Date.now() + 60000) } });
			log.error({ err, host_id, type }, 'Index cleanup retry failed');
		}
	}
}

/**
 * Shared claim/version-conditional publication for Mongo-backed types. Claims
 * each source row (atomically, version-guarded), imports claim-unique chunks,
 * conditionally marks indexed, and reconciles stale claims. Returns one
 * `{ id, success, error }` per source document.
 */
export async function publishClaimedDocuments(host_id, type, model, docs, options = {}) {
	const sourceDocs = (Array.isArray(docs) ? docs : [docs]).filter(Boolean);
	if (!sourceDocs.length || !model) return [];
	await ensureCollections(host_id);

	const sourceIdOf = (doc) => String(doc?._id ?? doc?.id ?? '');
	const results = new Map();
	const sourceEntries = [];
	const chunkCounts = new Map();
	const claimedDocs = [];
	const legacySources = [];

	for (const doc of sourceDocs) {
		const sourceId = sourceIdOf(doc);
		if (!sourceId) continue;
		const token = randomUUID();
		const version = doc.updatedAt ? { updatedAt: doc.updatedAt } : { updatedAt: { $exists: false } };
		// A failed cleanup must leave the previous index claim and its chunks intact.
		if (type === 'urls' && doc.page_cleanup_pending && !doc.crawl_enabled && !doc.in_trash) {
			try {
				await cleanupDisabledPages(doc);
			} catch {
				results.set(sourceId, { id: sourceId, success: false, error: 'page_cleanup_failed' });
				continue;
			}
		}
		const capturedPages = type === 'urls' && doc.in_trash ? await captureCrawledPageIds(host_id, sourceId) : [];
		let prev;
		try {
			prev = await model.findOneAndUpdate(
				{ _id: doc._id, host_id, ...version },
				// Retain displaced claims until their chunks have been removed.
				[{ $set: {
					index_claim: token,
					is_indexed: false,
					index_cleanup_claims: { $setUnion: [{ $ifNull: ['$index_cleanup_claims', []] }, [{ $ifNull: ['$index_claim', null] }]] },
				} }],
				{ timestamps: false, returnDocument: 'before', updatePipeline: true },
			).select('index_claim index_cleanup_claims +health').lean();
		} catch (err) {
			if (err?.name !== 'CastError') throw err;
			prev = null;
		}
		if (!prev) {
			// Stale or deleted: a newer version is already queued.
			results.set(sourceId, { id: sourceId, success: false, error: 'stale' });
			continue;
		}
		const obsoleteClaims = new Set([...(prev.index_cleanup_claims || []), prev.index_claim || null]);
		if (obsoleteClaims.delete(null)) legacySources.push(sourceId);
		for (const claim of obsoleteClaims) await removeDocumentsBySourceIds(host_id, type, [sourceId], { claim });
		if (type === 'urls' && doc.page_project_pending && !doc.in_trash) await syncCrawledPageProject(doc);
		if (capturedPages.length) await removeDocumentsByIds(host_id, 'pages', capturedPages);
		const chunks = toTypesenseDocs(type, doc, token);
		if (type === 'notes' || type === 'memory') {
			// Approval and undo do not change the source timestamp. Fence both changes.
			version['health.issue'] = prev.health?.issue ?? null;
			version['health.role'] = prev.health?.role ?? null;
			version['health.version'] = prev.health?.version ?? null;
			if (!doc.in_trash && prev.health && +prev.health.version === +doc.updatedAt) {
				if (prev.health.role === 'merged') for (const chunk of chunks) chunk.health_merged = true;
				if (prev.health.role === 'primary') chunks[0].health_answer = sanitizeText(prev.health.content || '');
			}
		}
		chunkCounts.set(sourceId, chunks.length);
		for (const chunk of chunks) sourceEntries.push({ sourceId, doc: chunk });
		claimedDocs.push({ doc, sourceId, token, version });
	}

	if (!sourceEntries.length) {
		return sourceDocs.map((doc) => {
			const id = sourceIdOf(doc);
			return results.get(id) || { id, success: false, error: 'stale' };
		});
	}

	await removeLegacyClaimlessChunks(host_id, type, legacySources);
	let importResults;
	try {
		importResults = await importDocuments(host_id, type, sourceEntries.map((entry) => entry.doc), options.action || 'upsert') ?? [];
	} catch (err) {
		await discardPublications(host_id, type, claimedDocs);
		throw err;
	}

	const successCounts = new Map();
	const failedIds = new Map();
	for (let i = 0; i < sourceEntries.length; i++) {
		const entry = sourceEntries[i];
		if (importResults[i]?.success) {
			successCounts.set(entry.sourceId, (successCounts.get(entry.sourceId) || 0) + 1);
		} else {
			failedIds.set(entry.sourceId, importResults[i]?.error || MISSING_IMPORT_RESULT_ERROR);
		}
	}

	const importedDocs = [];
	const rejected = [];
	for (const claimed of claimedDocs) {
		const { sourceId } = claimed;
		if ((successCounts.get(sourceId) || 0) !== chunkCounts.get(sourceId) || failedIds.has(sourceId)) {
			rejected.push(claimed);
			results.set(sourceId, { id: sourceId, success: false, error: failedIds.get(sourceId) || 'import_failed' });
		} else {
			importedDocs.push(claimed);
		}
	}

	// A failed response can hide a successful write, including one that arrived
	// after a newer publisher already cleaned up this attempt.
	await discardPublications(host_id, type, rejected);
	for (let i = 0; i < rejected.length; i += BATCH_LIMIT) {
		await model.updateMany({ host_id, $or: rejected.slice(i, i + BATCH_LIMIT).map(({ doc, token }) => ({ _id: doc._id, index_claim: token })) }, { $unset: { index_cleanup_claims: 1 } }, { timestamps: false });
	}

	const markFilter = ({ doc, token, version }) => ({ _id: doc._id, ...version, index_claim: token, ...(type === 'urls' && !doc.in_trash ? { page_project_pending: null } : {}) });
	const markUpdate = { $set: { is_indexed: true }, $unset: { index_cleanup_claims: 1 } };
	const staleDocs = [];
	for (let i = 0; i < importedDocs.length; i += BATCH_LIMIT) {
		const batch = importedDocs.slice(i, i + BATCH_LIMIT);
		const matchedCount = batch.length > 1 ? (await model.updateMany({ host_id, $or: batch.map(markFilter) }, markUpdate, { timestamps: false })).matchedCount : 0;
		// A partial match cannot identify which rows were acknowledged. Repeat
		// the guarded marks to identify them atomically, including any newer edits.
		for (const claimed of batch) {
			const { sourceId } = claimed;
			const marked = matchedCount === batch.length || await model.findOneAndUpdate(
				{ host_id, ...markFilter(claimed) },
				markUpdate,
				{ timestamps: false, returnDocument: 'after' },
			).select('_id').lean();
			if (marked) results.set(sourceId, { id: sourceId, success: true, error: null });
			else staleDocs.push(claimed);
		}
	}

	// Reconcile lost claims: remove only this worker's own chunks and requeue
	// conditionally (still holding the claim + version) so a newer publisher's
	// mark is never overwritten.
	await discardPublications(host_id, type, staleDocs);
	for (const { doc, sourceId, token, version } of staleDocs) {
		await model.findOneAndUpdate(
			{ _id: doc._id, host_id, ...version, index_claim: token },
			{ $set: { is_indexed: false } },
			{ timestamps: false },
		).select('_id').lean();
		results.set(sourceId, { id: sourceId, success: false, error: 'stale' });
	}

	if (staleDocs.length) {
		log.warn({ staleCount: staleDocs.length, type, host_id }, 'Streamient indexer: repaired lost publications');
	}

	return sourceDocs.map((doc) => {
		const id = sourceIdOf(doc);
		return results.get(id) || { id, success: false, error: null };
	});
}

/**
 * Remove documents by filter from a collection.
 */
export async function removeDocumentsByFilter(host_id, type, filterBy, options = {}) {
	const ts = getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	return withTypesenseResilience(
		`delete by filter ${collectionName}`,
		async () => {
			try {
				const result = await ts.collections(collectionName).documents().delete({ filter_by: filterBy, ...options });
				if (result?.num_deleted) await invalidateMcpCursors(host_id);
				return result;
			} catch (err) {
				if (err?.httpStatus === 404) return null;
				throw err;
			}
		},
	);
}

// Typesense sends filter_by in the URL. Its batch_size only controls server-side work.
export async function removeDocumentsBySourceIds(host_id, type, sourceIds, options = {}) {
	const unique = [...new Set((sourceIds || []).map((id) => String(id)).filter(Boolean))];
	let total = null;
	for (let i = 0; i < unique.length; i += INDEX_CLEANUP_BATCH_SIZE) {
		const ids = unique.slice(i, i + INDEX_CLEANUP_BATCH_SIZE);
		const filters = [`source_id:=[${ids.map(exactFilterValue).join(',')}]`];
		if (options.claim) filters.push(`claim:=${exactFilterValue(options.claim)}`);
		const tasks = [];
		if (type === 'urls' && !options.claim) tasks.push(removeCrawledPages(host_id, ids), CrawlState.deleteMany({ host_id, parent_url_id: { $in: ids } }));
		tasks.push(removeDocumentsByFilter(host_id, type, filters.join(' && '), { batch_size: 250 }));
		const outcomes = await Promise.allSettled(tasks);
		const failures = outcomes.filter((entry) => entry.status === 'rejected');
		if (failures.length) throw failures.length === 1 ? failures[0].reason : new AggregateError(failures.map((entry) => entry.reason), 'URL cleanup failed');
		const result = outcomes.at(-1).value;
		if (result) total = { num_deleted: (total?.num_deleted || 0) + (result.num_deleted || 0) };
	}
	return total;
}

export async function syncCrawledPageProject(url) {
	const { _id, host_id, project } = url;
	const collection = buildCollectionName('pages', host_id);
	const filter_by = `parent_url_id:=${exactFilterValue(String(_id))} && project_id:!=${exactFilterValue(String(project))}`;
	await withTypesenseResilience(`move crawled pages ${collection}`, async () => {
		try {
			const result = await getTypesenseClient().collections(collection).documents().update({ project_id: String(project) }, { filter_by });
			if (result?.num_updated) await invalidateMcpCursors(host_id);
		} catch (err) {
			if (err.httpStatus !== 404) throw err;
		}
	});
	// A second move can finish while the remote update is in flight. Queue its
	// current project again if our write could have overwritten that move.
	const result = await Url.updateOne({ _id, host_id, project, page_project_pending: url.page_project_pending }, { $unset: { page_project_pending: 1 } }, { timestamps: false });
	if (!result.matchedCount) await Url.updateOne({ _id, host_id, project: { $ne: project } }, { $set: { page_project_pending: randomUUID(), is_indexed: false } }, { timestamps: false });
}

// Snapshot claim-specific IDs before checking the disable operation. A later
// re-enable publishes different IDs and must survive an old cleanup retry.
export async function cleanupDisabledPages({ _id, host_id, page_cleanup_pending }) {
	if (!page_cleanup_pending) return 0;
	const filter = { _id, host_id, page_cleanup_pending, crawl_enabled: false };
	const ids = await captureCrawledPageIds(host_id, _id);
	let deleted = 0;
	if (ids.length) {
		const current = await Url.updateOne(filter, { $set: { crawl_enabled: false } }, { timestamps: false });
		if (!current.matchedCount) return 0;
		const result = await removeDocumentsByIds(host_id, 'pages', ids);
		deleted = result?.num_deleted || 0;
	}
	await Url.updateOne(filter, { $unset: { page_cleanup_pending: 1 } }, { timestamps: false });
	return deleted;
}

export async function captureCrawledPageIds(host_id, parentId, sourceIds, { excludeClaimPrefix } = {}) {
	const parent = 'parent_url_id:=' + exactFilterValue(parentId);
	const filters = sourceIds ? exactIdFilters(sourceIds, parent + ' && source_id:=[') : [parent];
	const ids = [];
	for (const filter_by of filters) {
		const data = await getTypesenseClient().collections(buildCollectionName('pages', host_id)).documents().export({ filter_by, include_fields: excludeClaimPrefix ? 'id,claim' : 'id' }).catch((err) => { if (err.httpStatus === 404) return ''; throw err; });
		for (const line of String(data || '').split('\n')) {
			if (!line.trim()) continue;
			const { id, claim } = JSON.parse(line);
			if (!excludeClaimPrefix || !claim?.startsWith(excludeClaimPrefix)) ids.push(id);
		}
	}
	return ids;
}

export async function removeCrawledPages(host_id, parentIds, options = {}) {
	const filters = [`parent_url_id:=[${parentIds.map(exactFilterValue).join(',')}]`];
	if (options.claim) filters.push(`claim:=${exactFilterValue(options.claim)}`);
	return removeDocumentsByFilter(host_id, 'pages', filters.join(' && '), { batch_size: 250 });
}

export async function bulkRemoveDocuments(host_id, type, sourceIds) {
	const ids = [...new Set((sourceIds || []).map((id) => String(id)).filter(Boolean))];
	if (!ids.length) return [];
	await removeDocumentsBySourceIds(host_id, type, ids);
	return ids.map((id) => ({ id, success: true, error: null }));
}

/**
 * Search a single collection.
 */
function indexedMemoryOnly(result) {
	// Decision refs belong only to MongoDB, regardless of what an index returns.
	if (!result.hits?.some(({ document }) => isIndexedDecision(document))) return result;
	const { grouped_hits, ...safe } = result;
	return { ...safe, hits: safe.hits.filter(({ document }) => !isIndexedDecision(document)) };
}

// Large pending Trash filters must fit in a POST body, not the GET request line.
async function searchDocuments(ts, collection, params) {
	if (new URLSearchParams(params).toString().length <= INDEX_FILTER_BYTE_LIMIT) return ts.collections(collection).documents().search(params);
	const response = await ts.multiSearch.perform({ searches: [{ ...params, collection }] }, {});
	return validateMultiSearchResponse(response, 1).results[0];
}

// A combined question needs both kinds of evidence. Expand only the note
// embedding query with the labels used in source titles, never literal search.
function noteQuery(query) {
	if (!/\b(?:why|reason|rationale)\b/i.test(query) || !/\b(?:what remains|what(?:'s| is) (?:still )?(?:left|open|pending)|outstanding (?:work|tasks))\b/i.test(query)) return query;
	return query + ' decision candidate open task';
}

export async function searchCollection(host_id, type, query, options = {}) {
	const ts = getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	const isChunked = !!_chunk_fields[type] && options.group !== false;
	const requested = options.perPage || 10;
	// Over-fetch so source_id dedup (chunk collapse) can still fill the page.
	const fetchSize = isChunked ? Math.min(requested * 3, 250) : requested;
	const includeFields = resolveIncludeFields(options.include_fields, type);
	const params = {
		q: type === 'notes' && options.queryBy === 'embedding' ? noteQuery(query) : query,
		query_by: options.queryBy || 'title',
		prefix: false,
		per_page: options.paginate ? requested : fetchSize,
		page: options.page || 1,
		...options.extra,
	};
	if (options.offset !== undefined) {
		delete params.page;
		delete params.per_page;
		Object.assign(params, { offset: options.offset, limit: requested });
	}
	if (options.paginate && isChunked) Object.assign(params, { group_by: 'source_id', group_limit: 1 });
	if (includeFields) {
		params.include_fields = isChunked ? includeSourceIdField(includeFields) : includeFields;
	} else {
		params.exclude_fields = resolveExcludeFields(options.exclude_fields, type);
	}
	excludeIndexedAnswer(type, params);
	if (healthFilter(type)) await ensureCollections(host_id, { types: [type], maxAge: SEARCH_COLLECTION_TTL_MS });
	const applyActiveTrashFilter = await activeTrashFilter(host_id, [type]);
	const filterBy = combineFilters(applyActiveTrashFilter(type, options.filter_by), healthFilter(type));
	if (filterBy) params.filter_by = filterBy;
	return withTypesenseResilience(
		`search ${collectionName}`,
		async () => {
			const result = await searchDocuments(ts, collectionName, params);
			const normalized = options.paginate ? (options.strict ? validateSearchPage(result, params.per_page ?? requested, params.page, options.offset) : normalizeGroupedSearchResult(result)) : isChunked ? dedupeHitsBySourceId(result, requested) : result;
			return applyHealth(host_id, type, type === 'memory' ? indexedMemoryOnly(normalized) : normalized);
		},
		options.strict ? {} : { fallback: { hits: [], found: 0, out_of: 0, page: params.page || 1 } },
	);
}

// Keep semantic lookups small while preserving the order and independent outcome
// of each search in a batch.
export async function searchGraphSimilarity(host_id, nodes, { client } = {}) {
	const batchSize = 10;
	const applyActiveTrashFilter = await activeTrashFilter(host_id, nodes.map(node => node.type));
	const searches = nodes.map(({ type, name, project_id }) => ({
		collection: buildCollectionName(type, host_id),
		q: name,
		query_by: 'embedding',
		prefix: false,
		per_page: 4,
		page: 1,
		group_by: 'source_id',
		group_limit: 1,
		include_fields: 'id,source_id',
		filter_by: applyActiveTrashFilter(type, `project_id:=${SearchFilters.exact(project_id)}`),
	}));
	const outcomes = [];
	for (let start = 0; start < searches.length; start += batchSize) {
		const batch = searches.slice(start, start + batchSize);
		const results = await withTypesenseResilience(`graph multi-search host ${host_id}`, async () => {
			const response = await (client || getTypesenseClient()).multiSearch.perform({ searches: batch }, {});
			if (response?.error) throw Object.assign(new Error(response.error), { httpStatus: Number(response.code || 500) });
			return response?.results;
		}, { fallback: (error) => batch.map(() => ({ error })) });
		batch.forEach((search, index) => {
			const result = results?.[index];
			const normalized = result?.grouped_hits && !Array.isArray(result.grouped_hits) ? null : normalizeGroupedSearchResult(result);
			if (result?.error) {
				const error = result.error instanceof Error ? result.error : Object.assign(new Error(result.error), { httpStatus: Number(result.code || 500) });
				outcomes.push({ error });
			} else if (result?.search_cutoff || result?.partial || !Number.isSafeInteger(result?.found) || !Array.isArray(normalized?.hits) || normalized.hits.length !== Math.min(search.per_page, result.found) || (result.grouped_hits && result.grouped_hits.length !== normalized.hits.length) || normalized.hits.some((hit) => !hit?.document?.id)) {
				outcomes.push({ error: new Error('Incomplete Typesense graph search result') });
			} else {
				outcomes.push({ result: normalized });
			}
		});
	}
	return outcomes;
}

/**
 * List documents from a collection with minimal fields.
 * Uses q=* with title query_by to avoid embedding computation.
 * Automatically paginates if limit > 250 (Typesense max per_page).
 */
export async function listDocuments(host_id, type, options = {}) {
	const ts = getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	const limit = options.perPage || 250;
	const listQueryBy = type === 'emails' ? 'subject' : 'title';
	const listIncludeFields = type === 'emails' ? 'id,source_id,subject,project_id,created_at,updated_at' : 'id,title,tags,project_id,created_at';
	const baseParams = {
		q: '*',
		query_by: listQueryBy,
		include_fields: options.include_fields || listIncludeFields,
		exclude_fields: 'embedding',
	};
	const applyActiveTrashFilter = await activeTrashFilter(host_id, [type]);
	const filterBy = applyActiveTrashFilter(type, options.filter_by);
	if (filterBy) baseParams.filter_by = filterBy;
	if (options.sort_by) baseParams.sort_by = options.sort_by;
	if (options.group_by) {
		baseParams.group_by = options.group_by;
		baseParams.group_limit = options.group_limit || 1;
		baseParams.include_fields = includeSourceIdField(baseParams.include_fields);
	} else if (_chunk_fields[type] && options.group !== false) {
		baseParams.group_by = 'source_id';
		baseParams.group_limit = 1;
		baseParams.include_fields = includeSourceIdField(baseParams.include_fields);
	}
	if (options.group_max_candidates) baseParams.group_max_candidates = options.group_max_candidates;

	if (limit <= 250) {
		return withTypesenseResilience(
			`list ${collectionName}`,
			async () => {
				const params = { ...baseParams, per_page: limit, page: options.page || 1 };
				try {
					return normalizeGroupedSearchResult(await searchDocuments(ts, collectionName, params));
				} catch (err) {
					if (params.group_by && isMissingSourceIdError(err)) {
						return normalizeGroupedSearchResult(await searchDocuments(ts, collectionName, withoutGrouping(params)));
					}
					throw err;
				}
			},
			options.strict ? {} : { fallback: { hits: [], found: 0 } },
		);
	}

	// Paginate to collect up to limit hits
	const allHits = [];
	let page = 1;
	let found = 0;
	while (allHits.length < limit) {
		const res = await withTypesenseResilience(
			`list page ${collectionName}`,
			async () => {
				const params = { ...baseParams, per_page: 250, page };
				try {
					return normalizeGroupedSearchResult(await searchDocuments(ts, collectionName, params));
				} catch (err) {
					if (params.group_by && isMissingSourceIdError(err)) {
						return normalizeGroupedSearchResult(await searchDocuments(ts, collectionName, withoutGrouping(params)));
					}
					throw err;
				}
			},
			options.strict ? {} : { fallback: { hits: [], found: 0 } },
		);
		found = res.found || 0;
		if (!res.hits?.length) break;
		allHits.push(...res.hits);
		if (allHits.length >= found) break;
		page++;
	}
	if (allHits.length > limit) allHits.length = limit;
	return { hits: allHits, found };
}

export async function listIndexedPages(host_id, parentUrlId, options = {}, deps = {}) {
	const ts = deps.client || getTypesenseClient();
	const collectionName = buildCollectionName('pages', host_id);
	const page = Math.max(Number(options.page) || 1, 1);
	const perPage = Math.min(Math.max(Number(options.perPage) || 100, 1), 500);
	const baseParams = {
		q: '*',
		query_by: 'title',
		prefix: false,
		filter_by: combineFilters(`parent_url_id:=${exactFilterValue(parentUrlId)}`, 'chunk_index:=0'),
		include_fields: 'id,source_id,url,title,crawled_at',
		group_by: 'source_id',
		group_limit: 1,
		group_missing_values: false,
		sort_by: 'crawled_at:desc',
	};
	const searchPage = (typesensePage, size) => withTypesenseResilience(
		`list indexed pages ${collectionName}`,
		async () => {
			try {
				return normalizeGroupedSearchResult(await ts.collections(collectionName).documents().search({ ...baseParams, page: typesensePage, per_page: size }));
			} catch (err) {
				if (err?.httpStatus === 404) return { hits: [], found: 0, page: typesensePage };
				throw err;
			}
		},
	);

	if (perPage <= TYPESENSE_MAX_PAGE_SIZE) return searchPage(page, perPage);

	const start = (page - 1) * perPage;
	let typesensePage = Math.floor(start / TYPESENSE_MAX_PAGE_SIZE) + 1;
	let skip = start % TYPESENSE_MAX_PAGE_SIZE;
	let found = 0;
	const hits = [];
	while (hits.length < perPage) {
		const result = await searchPage(typesensePage, TYPESENSE_MAX_PAGE_SIZE);
		found = Number(result?.found) || 0;
		const pageHits = result?.hits || [];
		if (!pageHits.length) break;
		hits.push(...pageHits.slice(skip, skip + (perPage - hits.length)));
		if (typesensePage * TYPESENSE_MAX_PAGE_SIZE >= found) break;
		typesensePage++;
		skip = 0;
	}
	return { hits, found, page };
}

export async function getIndexedPage(host_id, parentUrlId, pageId, deps = {}) {
	const ts = deps.client || getTypesenseClient();
	const collectionName = buildCollectionName('pages', host_id);
	const filterBy = combineFilters(
		`parent_url_id:=${exactFilterValue(parentUrlId)}`,
		`source_id:=${exactFilterValue(pageId)}`,
	);
	const { range } = deps;
	const first = range ? Math.max(0, Math.floor((range.offset - _chunk_overlap) / _chunk_step)) : 0;
	const start = range ? range.offset - first * _chunk_step : 0;
	const limit = range ? Math.max(1, Math.ceil((start + range.limit - _chunk_overlap) / _chunk_step)) : 0;
	const chunks = [];
	let page = 1;
	let found = 0;

	do {
		let result;
		try {
			result = await withTypesenseResilience(
				`get indexed page ${collectionName}/${pageId}`,
				() => ts.collections(collectionName).documents().search({
					q: '*',
					query_by: 'title',
					prefix: false,
					filter_by: filterBy,
					include_fields: 'id,source_id,url,title,text_content,crawled_at,chunk_index,chunk_count,total_chars,claim',
					sort_by: 'chunk_index:asc',
					...(range ? { offset: Math.min(first, 2147483647), limit } : { page, per_page: TYPESENSE_MAX_PAGE_SIZE }),
				}),
			);
		} catch (err) {
			if ([400, 404].includes(err?.httpStatus) && /source_id|chunk_index/.test(err.message)) break;
			if (err?.httpStatus === 404) return null;
			throw err;
		}

		found = Math.max(Number(result?.found) || 0, found);
		const hits = result?.hits || [];
		if (range && found) {
			if (!hits.length && first >= found) {
				const head = await getIndexedPage(host_id, parentUrlId, pageId, { client: ts, range: { offset: 0, limit: 1 } });
				if (!head || head.total_chars === undefined) return head;
				return { ...head, text_content: '' };
			}
			const docs = hits.map((hit) => hit.document);
			const anchor = docs[0];
			// Legacy, incomplete or overlapping publications require the full reconstruction path.
			if (!Number.isSafeInteger(anchor?.total_chars) || anchor.chunk_count !== found || docs.length !== Math.min(limit, found - first) || !docs.every((doc, i) => validPageChunk(doc, anchor, first + i))) {
				return getIndexedPage(host_id, parentUrlId, pageId, { client: ts });
			}
			// A missing chunk can be masked by another publication outside this window.
			if (docs.length < found && (anchor.claim || Number.isSafeInteger(anchor.crawled_at))) {
				const filter_by = combineFilters(filterBy, anchor.claim ? `claim:=${exactFilterValue(anchor.claim)}` : `crawled_at:=${anchor.crawled_at}`);
				const count = await withTypesenseResilience(`count indexed page group ${collectionName}/${pageId}`, () => ts.collections(collectionName).documents().search({ q: '*', query_by: 'title', filter_by, per_page: 0 }));
				if (count.search_cutoff || count.found !== found) return getIndexedPage(host_id, parentUrlId, pageId, { client: ts });
			}
			const text_content = Array.from(mergePagePublication(docs).text_content).slice(start, start + range.limit).join('');
			return { id: pageId, url: anchor.url || '', title: anchor.title || '', crawled_at: anchor.crawled_at || 0, text_content, total_chars: anchor.total_chars, index_complete: true };
		}
		if (!hits.length) break;
		chunks.push(...hits.map((hit) => hit.document).filter(Boolean));
		page++;
	} while (chunks.length < found);

	if (!chunks.length) {
		// Pre-chunk pages use the document ID. Keep the parent filter on both paths.
		const legacy = await ts.collections(collectionName).documents().search({
			q: '*', query_by: 'title', per_page: 1,
			filter_by: combineFilters(`parent_url_id:=${exactFilterValue(parentUrlId)}`, `id:=${exactFilterValue(pageId)}`),
			include_fields: 'id,source_id,url,title,text_content,crawled_at',
		});
		const doc = legacy.hits?.[0]?.document;
		if (!doc || doc.source_id || doc.id !== pageId) return null;
		chunks.push(doc);
	}
	const { anchor, text_content, index_complete } = selectPagePublication(chunks);
	return {
		id: anchor.source_id || pageId,
		url: anchor.url || '',
		title: anchor.title || '',
		crawled_at: anchor.crawled_at || 0,
		text_content,
		index_complete,
	};
}

function validateMultiSearchResponse(response, expectedResults) {
	if (response?.error) throw Object.assign(new Error(response.error), { httpStatus: Number(response.code || 500) });
	if (response?.search_cutoff || response?.partial || !Array.isArray(response?.results) || response.results.length !== expectedResults) {
		const err = new Error('Typesense multi-search returned an incomplete response');
		err.code = 'TS_INCOMPLETE_MULTI_SEARCH';
		throw err;
	}
	for (const result of response.results) {
		if (!result?.error) continue;
		const err = new Error(result.error);
		err.httpStatus = Number(result.code || 500);
		throw err;
	}
	return response;
}

function validateSearchPage(result, perPage, page = 1, offset = (page - 1) * perPage) {
	if (result?.error) throw Object.assign(new Error(result.error), { httpStatus: Number(result.code || 500) });
	const normalized = normalizeGroupedSearchResult(result);
	const expected = Math.max(0, Math.min(perPage, result?.found - offset));
	if (result?.search_cutoff || result?.partial || !Number.isSafeInteger(result?.found) || result.found < 0 || !Array.isArray(normalized.hits) || normalized.hits.length !== expected || normalized.hits.some((hit) => !hit?.document)) {
		throw new Error('Incomplete Typesense search results');
	}
	return normalized;
}

function validateTrashUnionResponse(response) {
	if (response?.error) {
		const err = new Error(response.error);
		err.httpStatus = Number(response.code || 500);
		throw err;
	}
	if (!Array.isArray(response?.hits) || !Number.isFinite(Number(response.found))) {
		const err = new Error('Typesense trash union search returned an incomplete response');
		err.code = 'TS_INCOMPLETE_UNION_SEARCH';
		throw err;
	}
	return response;
}

/**
 * List exact trash anchor documents across tenant-scoped collections in one
 * multi-search request. Union mode provides correctly merged pagination;
 * federated mode provides exact per-collection counts.
 */
export async function listTrashDocuments(host_id, types = [..._trash_filtered_types], options = {}, deps = {}) {
	const ts = deps.client || getTypesenseClient();
	const selectedTypes = [...new Set(types)].filter((type) => _trash_filtered_types.has(type));
	const requested = Math.max(1, Number(options.perPage || TYPESENSE_MAX_PAGE_SIZE));
	if (options.union === true) {
		const searches = selectedTypes.map((type) => {
			const includeFields = resolveIncludeFields(options.include_fields, type);
			const search = {
				collection: buildCollectionName(type, host_id),
				q: '*',
				query_by: _trash_query_by[type],
				prefix: false,
				filter_by: combineFilters(options.filter_by, 'in_trash:=true', 'chunk_index:=0'),
				sort_by: options.sort_by || 'trashed_at:desc',
				exclude_fields: 'embedding',
			};
			if (includeFields) search.include_fields = includeFields;
			return search;
		});
		const pagination = Number.isSafeInteger(options.offset) && options.offset >= 0
			? { offset: options.offset, limit: requested }
			: { page: options.page || 1, per_page: requested };
		return withTypesenseResilience(
			`trash union search host ${host_id}`,
			async () => validateTrashUnionResponse(await ts.multiSearch.perform({ union: true, searches }, pagination)),
		);
	}
	const searches = selectedTypes.map((type) => {
		const includeFields = resolveIncludeFields(options.include_fields, type);
		const search = {
			collection: buildCollectionName(type, host_id),
			q: '*',
			query_by: _trash_query_by[type],
			prefix: false,
			per_page: Math.min(requested, TYPESENSE_MAX_PAGE_SIZE),
			page: 1,
			filter_by: combineFilters(options.filter_by, 'in_trash:=true', 'chunk_index:=0'),
			sort_by: options.sort_by || 'trashed_at:desc',
			exclude_fields: 'embedding',
		};
		if (includeFields) search.include_fields = includeFields;
		return search;
	});

	const response = await withTypesenseResilience(
		`trash multi-search host ${host_id}`,
		async () => validateMultiSearchResponse(await ts.multiSearch.perform({ searches }, {}), searches.length),
	);
	const merged = Object.fromEntries(selectedTypes.map((type) => [type, { hits: [], found: 0 }]));
	response.results.forEach((result, index) => {
		const type = selectedTypes[index];
		merged[type].found = Number(result.found || 0);
		merged[type].hits.push(...(result.hits || []));
	});
	for (const result of Object.values(merged)) {
		if (result.hits.length > requested) result.hits.length = requested;
	}
	return merged;
}

/** Export all indexed trash chunks for reconciliation. */
export async function exportTrashDocuments(host_id, type, deps = {}) {
	if (!_trash_filtered_types.has(type)) throw new Error(`Invalid trash collection type: ${type}`);
	const ts = deps.client || getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	const jsonl = await withTypesenseResilience(
		`export trash ${collectionName}`,
		() => ts.collections(collectionName).documents().export({ filter_by: 'in_trash:=true', include_fields: 'id,source_id,chunk_index,in_trash,trashed_at' }),
	);
	if (!jsonl) return [];
	return String(jsonl).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Multi-search across all collections for a host.
 */
export async function searchAll(host_id, query, options = {}) {
	const ts = getTypesenseClient();
	const filters = { project_id: options.projectId, tags: options.tags || [], types: options.types };
	const types = Object.keys(QUICK_SEARCH_FIELDS).filter((type) => (options.includeEmails !== false || type !== 'emails') && SearchFilters.includesType(filters, type));
	if (!types.length) return {};
	if (options.strict) await ensureCollections(host_id, { types, maxAge: SEARCH_COLLECTION_TTL_MS });
	else await ensureCollections(host_id).catch((err) => log.warn({ err, host_id }, 'Typesense collection ensure failed before search'));
	const requested = Math.min(TYPESENSE_MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(options.perPage) || 5)));
	// Rank distinct documents so long files do not consume the entire context.
	const applyActiveTrashFilter = await activeTrashFilter(host_id, types);
	const searches = types.map((type) => {
		const includeFields = resolveIncludeFields(options.include_fields, type);
		const search = { group_by: 'source_id', group_limit: 1, group_missing_values: false, collection: buildCollectionName(type, host_id), query_by: query ? 'embedding' : QUICK_SEARCH_FIELDS[type].query_by };
		if (query) search.vector_query = 'embedding:([], k:1000)';
		if (query && type === 'notes') search.q = noteQuery(query);
		const filterBy = combineFilters(applyActiveTrashFilter(type), SearchFilters.typesense(filters), healthFilter(type));
		if (filterBy) search.filter_by = filterBy;
		if (includeFields) {
			search.include_fields = _chunk_fields[type] ? includeSourceIdField(includeFields) : includeFields;
		} else {
			search.exclude_fields = resolveExcludeFields(options.exclude_fields, type);
		}
		excludeIndexedAnswer(type, search);
		return search;
	});
	const commonSearchParams = { q: query || '*', prefix: false, per_page: requested };

	const results = await withTypesenseResilience(
		`multiSearch host ${host_id}`,
		async () => {
			const response = await groupedMultiSearch(ts, searches, commonSearchParams, options.signal);
			if (options.strict) for (const result of response.results) validateSearchPage(result, requested);
			return response;
		},
		options.strict ? {} : { fallback: { results: types.map(() => ({ hits: [], found: 0, out_of: 0, page: 1 })) } },
	);
	const merged = Object.fromEntries(types.map((type) => [type, null]));
	await Promise.all(types.map(async (type, i) => {
		const { grouped_hits, ...result } = normalizeGroupedSearchResult(results.results[i]);
		merged[type] = await applyHealth(host_id, type, type === 'memory' ? indexedMemoryOnly(result) : result);
	}));
	if (merged.memory && options.includeDecisions !== false) merged.memory = mergeDecisionHits(await searchDecisions(host_id, { ...filters, query }, 0, requested), merged.memory, requested);
	return merged;
}

const QUICK_SEARCH_FIELDS = {
	notes: {
		query_by: 'title,text_content,tags,health_answer',
		include_fields: 'id,source_id,title,text_content,tags,project_id,created_at,updated_at',
		highlight_fields: 'title,text_content,tags',
	},
	memory: {
		query_by: 'title,content,source,tags,health_answer',
		include_fields: 'id,source_id,title,content,source,tags,project_id,created_at,updated_at',
		highlight_fields: 'title,content,source,tags',
	},
	urls: {
		query_by: 'title,url,description,text_content,tags',
		include_fields: 'id,source_id,title,url,description,text_content,tags,project_id,created_at,updated_at',
		highlight_fields: 'title,url,description,text_content,tags',
	},
	emails: {
		query_by: 'subject,from,to,cc,bcc,from_emails,to_emails,cc_emails,bcc_emails,participant_emails,text_content,attachment_text_content',
		include_fields: 'id,source_id,subject,from,to,cc,bcc,mailbox,labels,text_content,attachment_text_content,project_id,created_at,updated_at',
		highlight_fields: 'subject,from,to,cc,bcc,from_emails,to_emails,cc_emails,bcc_emails,participant_emails,text_content,attachment_text_content',
	},
	pages: {
		query_by: 'title,url,text_content',
		include_fields: 'id,source_id,title,url,parent_url_id,text_content,project_id,crawled_at',
		highlight_fields: 'title,url,text_content',
	},
	vault_files: {
		query_by: 'title,path,kind,mime_type,text_content',
		include_fields: 'id,source_id,title,path,kind,mime_type,size,text_content,project_id,created_at,updated_at',
		highlight_fields: 'title,path,text_content',
	},
};

// A total budget shares slots across types, resuming at the next type on the
// next page. Skip whole rotations in bulk so a large page number stays cheap.
function mcpWindows(results, page, perPage, budget) {
	const windows = results.map(({ found }) => ({ found, offset: 0, limit: 0 }));
	let cursor = 0;
	for (let remaining = page; remaining > 0;) {
		const active = windows.filter((item) => item.offset < item.found);
		if (!active.length) break;
		const share = Math.min(budget, perPage * active.length);
		const cycles = Math.min(Math.floor((remaining - 1) / active.length), ...active.map((item) => Math.floor((item.found - item.offset) / share)));
		if (cycles) {
			for (const item of active) item.offset += cycles * share;
			remaining -= cycles * active.length;
			continue;
		}
		let available = Math.min(budget, active.reduce((sum, item) => sum + Math.min(perPage, item.found - item.offset), 0));
		while (available > 0) {
			const item = windows[cursor];
			cursor = (cursor + 1) % windows.length;
			if (item.offset + item.limit >= item.found || item.limit >= perPage) continue;
			item.limit++;
			available--;
		}
		remaining--;
		if (!remaining) break;
		for (const item of active) {
			item.offset += item.limit;
			item.limit = 0;
		}
	}
	return windows;
}

// A shared generation catches index changes across workers. Also check the
// previous boundary, or all consumed IDs for indexes created before revision tracking.
const mcpCursorSecret = config.sessionSecret === 'change-me' ? randomUUID() : config.sessionSecret;

function signMcpCursor(scope, payload) {
	return createHmac('sha256', mcpCursorSecret).update(JSON.stringify(['mcp-search-v2', scope, payload])).digest('base64url');
}

function mcpBoundary(hits) {
	return createHash('sha256').update(JSON.stringify(hits.map(({ document }) => document.decision_version === undefined ? document.id : [document.id, document.decision_version]))).digest('base64url');
}

function invalidMcpCursor() {
	return Object.assign(new Error('Invalid or expired search cursor. Restart from page 1.'), { status: 400, code: 'invalid_cursor' });
}

function changedMcpSearch() {
	return Object.assign(new Error('Search results changed. Restart from page 1.'), { status: 409, code: 'search_changed' });
}

function readMcpCursor(scope, cursor) {
	if (typeof cursor !== 'string' || cursor.length > MCP_CURSOR_MAX_CHARS || !/^[\w-]+\.[\w-]{43}$/.test(cursor)) throw invalidMcpCursor();
	const [payload, signature] = cursor.split('.');
	if (!timingSafeEqual(Buffer.from(signature), Buffer.from(signMcpCursor(scope, payload)))) throw invalidMcpCursor();
	const [expires, page, counts] = JSON.parse(Buffer.from(payload, 'base64url'));
	if (expires <= Date.now()) throw invalidMcpCursor();
	return { expires, page, counts };
}

export function compactSearchHit(hit, matchIndex) {
	const { content, text_content, attachment_text_content, attachment_offset, chunk_index, total_chars, excerpt, claim, ...document } = hit.document;
	const fields = ['text_content', 'content', 'attachment_text_content', 'description'];
	const snippet = (field) => hit.highlight?.[field]?.snippet || hit.highlights?.find((entry) => entry.field === field)?.snippet;
	const highlighted = fields.find(snippet);
	const metadataOnly = !highlighted && (Object.keys(hit.highlight || {}).length > 0 || hit.highlights?.length > 0);
	const attachment = matchIndex && !metadataOnly && (highlighted ? highlighted === 'attachment_text_content' : attachment_text_content && (!text_content || (matchIndex(attachment_text_content) >= 0 && matchIndex(text_content) < 0)));
	if (attachment) document.match_field = 'attachment_text_content';
	let evidence = content || text_content || document.description || excerpt || '';
	if (metadataOnly) evidence = [...Object.values(hit.highlight || {}), ...(hit.highlights || [])].find((entry) => typeof entry?.snippet === 'string')?.snippet || '';
	else if (highlighted) evidence = snippet(highlighted);
	else if (attachment) evidence = attachment_text_content;
	const text = cleanSearchText(String(evidence));
	// Only code-point chunks carry total_chars. Older indexes use UTF-16 units.
	const source = attachment ? attachment_text_content : content || text_content;
	const start = attachment ? attachment_offset : Number.isSafeInteger(chunk_index) ? chunk_index * _chunk_step : undefined;
	if (matchIndex && !metadataOnly && source && highlighted !== 'description' && Number.isSafeInteger(total_chars) && Number.isSafeInteger(start) && start >= 0 && start < total_chars) {
		document.match_offset = start;
		// Sanitizing controls can shorten a chunk. Keep the safe start in that case.
		const match = matchIndex(source);
		if (match > 0 && Array.from(source).length === Math.min(_chunk_size, total_chars - start)) {
			document.match_offset += Array.from(source.slice(0, match)).length;
		}
	}
	if (text) {
		const previewStart = Math.max(0, Math.min((matchIndex?.(text) ?? 0) - 120, text.length - MCP_SEARCH_FIELD_CHARS));
		document.excerpt = searchPreview(text, previewStart);
	}
	if (document.crawled_at) document.updated_at ??= document.crawled_at;
	return sanitizeDeep({ document: compactMetadata(document), vector_distance: hit.vector_distance, text_match_info: hit.text_match_info });
}

async function groupedMultiSearch(ts, searches, params, signal) {
	signal?.throwIfAborted();
	const response = await ts.multiSearch.perform({ searches }, params, { abortSignal: signal });
	const legacy = searches.flatMap((search, index) => {
		const result = response?.results?.[index];
		return [400, 404].includes(result?.code) && result.error?.includes('source_id') ? [index] : [];
	});
	if (legacy.length) {
		// Pre-chunk collections have no source_id. Keep the query, filters,
		// ordering and pagination unchanged; only retry those collections.
		signal?.throwIfAborted();
		const fallback = await ts.multiSearch.perform({ searches: legacy.map((index) => withoutGrouping(searches[index])) }, params, { abortSignal: signal });
		validateMultiSearchResponse(fallback, legacy.length);
		legacy.forEach((index, i) => { response.results[index] = fallback.results[i]; });
	}
	validateMultiSearchResponse(response, searches.length);
	return response;
}

async function mcpMultiSearch(hostId, searches, signal, filters) {
	const memory = searches.findIndex(({ collection }) => collection === buildCollectionName('memory', hostId));
	const window = searches[memory];
	const limit = window?.limit ?? window?.per_page;
	const offset = window?.offset ?? (window?.page ? (window.page - 1) * limit : 0);
	const decisions = window ? await searchDecisions(hostId, filters, offset, limit) : null;
	if (decisions?.found && limit) {
		const { page, per_page, ...search } = window;
		searches = searches.with(memory, { ...search, offset: Math.max(0, offset - decisions.found), limit: limit - decisions.hits.length });
		if (searches[memory].limit === 0) searches[memory] = { ...window, page: 1, per_page: 0 };
	}
	const ts = getTypesenseClient();
	return withTypesenseResilience(`MCP search host ${hostId}`, async () => {
		const response = await groupedMultiSearch(ts, searches, {}, signal);
		return response.results.map((result, index) => {
			const { hits = searches[index].per_page === 0 ? [] : undefined, found, out_of = 0 } = normalizeGroupedSearchResult(result);
			if (result.search_cutoff || !Number.isSafeInteger(found) || found < 0 || !Number.isSafeInteger(out_of) || out_of < 0 || !Array.isArray(hits) || hits.some((hit) => !hit?.document?.id)) throw new Error('Incomplete Typesense search results');
			if (result.grouped_hits && hits.length !== result.grouped_hits.length) throw new Error('Incomplete Typesense search group');
			const data = { hits, found, out_of };
			if (index !== memory) return data;
			const legacy = { ...data, hits: hits.map((hit) => isIndexedDecision(hit.document) ? { document: { id: hit.document.id }, invalidDecisionHit: true } : hit) };
			return decisions.found ? mergeDecisionHits(decisions, legacy, limit) : legacy;
		});
	});
}

export async function searchMcp(hostId, input, { type, filters = SearchFilters.parse(input, { strictTypes: true, endpointType: type }), includeEmails = true, userId, pagination, signal } = {}) {
	signal?.throwIfAborted();
	const { cursor, per_page: perPage = input.options?.perPage ?? 5, max_results: budget, mode = 'semantic' } = input;
	let { page = 1 } = input;
	if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100 || (budget !== undefined && (!Number.isInteger(budget) || budget < 1 || budget > 100))) throw Object.assign(new Error('Use a positive page and 1–100 results.'), { status: 400 });
	if (!['semantic', 'keyword'].includes(mode)) throw Object.assign(new Error('Invalid search mode'), { status: 400 });
	const types = Object.keys(QUICK_SEARCH_FIELDS).filter((key) => (!type || key === type) && (includeEmails || key !== 'emails') && SearchFilters.includesType(filters, key));
	const capped = types.length > 1 && budget < perPage * types.length;
	if (cursor !== undefined && (!capped || input.page !== undefined)) throw invalidMcpCursor();
	const checkRevision = capped;
	const revision = async () => (await Tenant.findOne({ host_id: hostId }).select('index_revision').lean())?.index_revision;
	const generation = checkRevision ? await revision() : null;
	const scope = [String(hostId), String(userId), filters, types, mode, budget, perPage, generation];
	const continuation = cursor === undefined ? null : readMcpCursor(scope, cursor);
	if (continuation) page = continuation.page;
	if (!types.length) return type ? { found: 0, page, hits: [], has_more: false } : {};
	const semantic = filters.query && mode === 'semantic';
	const query = filters.query;
	// Match the original string. Lowercasing can change the number of code points.
	let pattern;
	const matchIndex = (value) => query.length <= value.length ? value.search(pattern ??= new RegExp(RegExp.escape(query), 'iu')) : -1;
	const [applyActiveTrashFilter] = await Promise.all([activeTrashFilter(hostId, types), !continuation && ensureCollections(hostId, { maxAge: SEARCH_COLLECTION_TTL_MS, types })]);
	const searches = types.map((key) => {
		const fields = QUICK_SEARCH_FIELDS[key];
		const filterBy = combineFilters(applyActiveTrashFilter(key), SearchFilters.typesense(filters), healthFilter(key));
		return {
			collection: buildCollectionName(key, hostId),
			q: semantic && key === 'notes' ? noteQuery(query) : query || '*',
			query_by: semantic ? 'embedding' : fields.query_by,
			prefix: false,
			group_by: 'source_id',
			group_limit: 1,
			group_missing_values: false,
			include_fields: fields.include_fields + ',chunk_index,total_chars' + (key === 'emails' ? ',attachment_offset' : '') + (input.include_passages === true && (key === 'notes' || key === 'memory') ? ',claim' : ''),
			...(filterBy ? { filter_by: filterBy } : {}),
			// A fixed candidate set prevents page size from changing vector ranks.
			...(semantic ? { vector_query: 'embedding:([], k:1000)' } : { highlight_fields: fields.highlight_fields }),
		};
	});

	const size = Math.min(perPage, budget ?? perPage);
	for (let attempt = 0; ; attempt++) {
		if (attempt && !continuation) await ensureCollections(hostId, { maxAge: SEARCH_COLLECTION_TTL_MS, types });
		try {
			// Keyword and filtered searches often have sparse collections. Fetch at most
			// three candidates per type. For broad queries predict the first rotation.
			const prefetch = capped && page === 1 && budget <= MCP_FIRST_PAGE_PREFETCH_LIMIT && ((query && mode === 'keyword') || filters.project_id || filters.tags.length);
			let results;
			if (continuation) {
				results = continuation.counts.map(([found, out_of, overlap, boundary]) => ({ found, out_of, overlap, boundary, hits: [] }));
			} else if (capped && !prefetch) {
				const initial = page === 1 ? mcpWindows(types.map(() => ({ found: perPage })), 1, perPage, budget) : [];
				results = await mcpMultiSearch(hostId, searches.map((search, index) => ({ ...search, page: 1, per_page: initial[index]?.limit ?? 0 })), signal, { ...filters, query });
			} else {
				results = await mcpMultiSearch(hostId, searches.map((search) => ({ ...search, page, per_page: size })), signal, { ...filters, query });
			}
			const windows = capped ? mcpWindows(results, page, perPage, budget) : results.map(() => ({ offset: (page - 1) * size, limit: size }));
			if (prefetch) {
				results.forEach((result, index) => {
					if (result.hits.length < Math.min(size, result.found)) throw changedMcpSearch();
					// Only returned IDs may participate in the signed cursor boundary.
					result.hits = result.hits.slice(0, windows[index].limit);
				});
			} else if (capped) {
				const indexes = windows.flatMap(({ limit }, index) => limit > results[index].hits.length ? [index] : []);
				if (continuation) await ensureCollections(hostId, { maxAge: SEARCH_COLLECTION_TTL_MS, types: indexes.map((index) => types[index]) });
				const requests = indexes.map((index) => {
					const previous = results[index];
					const fetched = previous.hits.length - (previous.overlap || 0);
					return { ...searches[index], offset: windows[index].offset + fetched, limit: windows[index].limit - fetched };
				});
				const slices = requests.length ? await mcpMultiSearch(hostId, requests, signal, { ...filters, query }) : [];
				indexes.forEach((index, i) => {
					const { boundary, overlap, found } = results[index];
					if (overlap) {
						const prior = slices[i].hits.splice(0, overlap);
						if (mcpBoundary(prior) !== boundary) throw invalidMcpCursor();
						if (!generation) results[index].prior = prior;
					}
					if (slices[i].found !== found) {
						if (continuation) throw invalidMcpCursor();
						throw changedMcpSearch();
					}
					results[index].hits.push(...slices[i].hits);
				});
			}
			const output = Object.fromEntries(types.map((key) => [key, null]));
			await Promise.all(types.map(async (key, index) => {
				const { found, out_of, hits } = results[index];
				const { offset, limit } = windows[index];
				if (hits.length < Math.min(limit, found - offset)) throw changedMcpSearch();
				const pageHits = hits.slice(0, limit);
				const resolved = await applyHealth(hostId, key, { hits: pageHits, found });
				const selected = resolved.hits.map((hit) => compactSearchHit(hit, query ? matchIndex : null));
				results[index].resolved = resolved.hits;
				output[key] = { found: resolved.found, out_of, page, hits: selected, has_more: offset + pageHits.length < found };
			}));
			if (input.include_passages === true) {
				const passageReads = [];
				for (let i = 0; i < 3 && passageReads.length < 3; i++) {
					for (const key of ['notes', 'memory']) {
						const hit = output[key]?.hits[i];
						if (!hit || passageReads.length === 3) continue;
						const indexed = results[types.indexOf(key)].resolved[i].document;
						if (indexed.health_role === 'primary' || isDecisionRef(indexed.source_id || indexed.id)) continue;
						signal?.throwIfAborted();
						passageReads.push(readSourcePassage(INDEXED_TYPE_MODELS[key], _chunk_fields[key][0], hostId, filters, indexed, hit.document.match_offset, query ? matchIndex : null)
							.catch(() => null).then(passage => { hit.document.source_passage = passage; }));
					}
				}
				await Promise.all(passageReads);
				signal?.throwIfAborted();
			}
			if (output.memory) {
				const raw = results[types.indexOf('memory')].resolved;
				output.memory.hits = output.memory.hits.filter((_, i) => !raw[i].invalidDecisionHit);
			}
			// A publication may complete while the continuation or refill is in flight.
			if (checkRevision && generation !== await revision()) throw continuation ? invalidMcpCursor() : changedMcpSearch();
			if (pagination && capped && Object.values(output).some((item) => item.has_more)) {
				const expires = continuation?.expires ?? Date.now() + 300_000;
				// Without a revision, keep verification inside one Typesense window.
				// Larger reads can still use numbered pages with has_more.
				const counts = results.map(({ found, out_of, hits, prior = [], overlap, boundary }) => {
					if (!hits.length) return [found, out_of, overlap, boundary];
					const previous = generation ? hits.slice(-1) : prior.concat(hits);
					return [found, out_of, previous.length, mcpBoundary(previous)];
				});
				if (!generation && counts.some(([found, , overlap], index) => windows[index].offset + windows[index].limit < found && overlap + size > 250)) return output;
				const payload = Buffer.from(JSON.stringify([expires, page + 1, counts])).toString('base64url');
				pagination.next_cursor = payload + '.' + signMcpCursor(scope, payload);
			}
			return type ? output[type] : output;
		} catch (err) {
			if (err.httpStatus !== 404) throw err;
			ensuredCollectionHosts.delete(hostId);
			if (attempt) throw err;
		}
	}
}

/**
 * Fast lexical multi-search for the authenticated app command palette.
 * This intentionally avoids embedding search and conversational AI so short
 * keyword queries such as email subjects return immediately with highlights.
 */
export async function quickSearch(host_id, query, options = {}) {
	const includeEmails = options.includeEmails !== false;
	const requestedTypes = options.types || Object.keys(QUICK_SEARCH_FIELDS);
	const types = [...new Set(requestedTypes)].filter((type) => Object.hasOwn(QUICK_SEARCH_FIELDS, type) && (includeEmails || type !== 'emails'));
	const groupBySource = Boolean(options.types);
	const perPage = Math.min(Math.max(parseInt(options.perPage, 10) || 6, 1), groupBySource ? 50 : 20);
	const q = String(query || '').trim();
	if (!q || !types.length) return {};

	await ensureCollections(host_id, { types, maxAge: SEARCH_COLLECTION_TTL_MS });
	const ts = getTypesenseClient();
	const applyActiveTrashFilter = await activeTrashFilter(host_id, types);
	const searches = types.map((type) => {
		const fields = QUICK_SEARCH_FIELDS[type];
		const filters = [];
		if (options.projectId) filters.push(`project_id:=${exactFilterValue(options.projectId)}`);
		const filterBy = combineFilters(applyActiveTrashFilter(type, filters.join(' && ')), healthFilter(type));
		return {
			collection: buildCollectionName(type, host_id),
			q,
			query_by: fields.query_by,
			prefix: true,
			per_page: groupBySource ? perPage : perPage * (_chunk_fields[type] ? 3 : 1),
			...(groupBySource && _chunk_fields[type] ? { group_by: 'source_id', group_limit: 1 } : {}),
			include_fields: includeSourceIdField(fields.include_fields),
			highlight_fields: fields.highlight_fields,
			highlight_start_tag: '__kk_hl_start__',
			highlight_end_tag: '__kk_hl_end__',
			exclude_fields: _ts_exlude_default,
			sort_by: type === 'pages' ? '_text_match:desc,crawled_at:desc' : '_text_match:desc,updated_at:desc',
			...(filterBy ? { filter_by: filterBy } : {}),
		};
	});

	const results = await withTypesenseResilience(
		`quick search host ${host_id}`,
		async () => {
			const response = await ts.multiSearch.perform({ searches }, {});
			const missingGroups = searches.flatMap((search, index) => {
				const result = response?.results?.[index];
				return search.group_by && isMissingSourceIdError({ httpStatus: result?.code, message: result?.error }) ? [index] : [];
			});
			if (missingGroups.length) {
				const fallback = await ts.multiSearch.perform({ searches: missingGroups.map((index) => ({ ...withoutGrouping(searches[index]), per_page: perPage * 3 })) }, {});
				validateMultiSearchResponse(fallback, missingGroups.length);
				missingGroups.forEach((index, i) => { response.results[index] = fallback.results[i]; });
			}
			validateMultiSearchResponse(response, searches.length);
			return response.results.map((result, i) => {
				const page = validateSearchPage(result, missingGroups.includes(i) ? perPage * 3 : searches[i].per_page);
				if (page.hits.some((hit) => !hit.document.id)) throw new Error('Incomplete Typesense quick search hit');
				return page;
			});
		},
	);

	const merged = Object.fromEntries(types.map((type) => [type, null]));
	await Promise.all(types.map(async (type, i) => {
		const result = dedupeHitsBySourceId(results[i], perPage);
		merged[type] = await applyHealth(host_id, type, type === 'memory' ? indexedMemoryOnly(result) : result);
	}));
	if (merged.memory && options.includeDecisions !== false) merged.memory = mergeDecisionHits(await searchDecisions(host_id, { project_id: options.projectId, query: q }, 0, perPage), merged.memory, perPage);
	return merged;
}

/**
 * Get document count for a specific collection, optionally filtered by project.
 * Uses Typesense search with per_page=0 to get only the count.
 */
export async function getFilteredCount(host_id, type, projectId) {
	const ts = getTypesenseClient();
	const collectionName = buildCollectionName(type, host_id);
	try {
		const countQueryBy = type === 'emails' ? 'subject' : 'title';
		const search = {
			q: '*',
			query_by: countQueryBy,
			per_page: 0,
			exclude_fields: _ts_exlude_default,
		};
		const applyActiveTrashFilter = await activeTrashFilter(host_id, [type]);
		const filterBy = applyActiveTrashFilter(type, projectId ? `project_id:=${exactFilterValue(projectId)}` : '');
		if (filterBy) search.filter_by = filterBy;
		if (_chunk_fields[type]) {
			search.group_by = 'source_id';
			search.group_limit = 1;
		}
		const result = await withTypesenseResilience(
			`count search ${collectionName}`,
			async () => {
				try {
					return await searchDocuments(ts, collectionName, search);
				} catch (err) {
					if (search.group_by && isMissingSourceIdError(err)) {
						return searchDocuments(ts, collectionName, withoutGrouping(search));
					}
					throw err;
				}
			},
			{ fallback: { found: 0 } },
		);
		return result.found || 0;
	} catch (err) {
		log.error({ err, collection: collectionName }, 'getFilteredCount failed');
		return 0;
	}
}

// Compare only the exported chunk IDs, never a whole source. A concurrent
// publication has a new claim and therefore different immutable chunk IDs.
async function pruneReindexChunks(host_id, { type, model, query = {} }, chunks) {
	const ids = [...new Set(chunks.map((chunk) => chunk.source_id))];
	const sources = await model.find({ host_id, ...query, _id: { $in: ids } }).select('_id index_claim').lean();
	const claims = new Map(sources.map((source) => [String(source._id), source.index_claim || null]));
	const confirmed = new Map();
	const obsolete = [];
	for (const { id, source_id, claim } of chunks) {
		if (claims.get(source_id) === (claim || null)) continue;
		if (!confirmed.has(source_id)) {
			// Requeue suspect sources and use the atomic result to protect any
			// publication that became current while the export was in flight.
			const current = await model.findOneAndUpdate({ host_id, ...query, _id: source_id }, { $set: { is_indexed: false } }, { timestamps: false, returnDocument: 'after' }).select('index_claim').lean();
			confirmed.set(source_id, current);
		}
		const current = confirmed.get(source_id);
		if (!current || (current.index_claim || null) !== (claim || null)) obsolete.push(id);
	}
	if (obsolete.length) await removeDocumentsByIds(host_id, type, obsolete);
}

// Keep the exact ID filter below the request URL size limit.
const REINDEX_PRUNE_BATCH_SIZE = 75;

function parseReindexChunk(line) {
	const { id, source_id, claim } = JSON.parse(line);
	if (typeof id !== 'string' || !id || (source_id != null && typeof source_id !== 'string') || (claim != null && typeof claim !== 'string')) throw new Error('Invalid reindex chunk metadata');
	// Pre-claim chunks used the source ID or source_id_chunk_N as their ID.
	return { id, source_id: source_id || id.split('_')[0], claim };
}

async function reconcileReindexCollection(host_id, entry) {
	const collection = getTypesenseClient().collections(buildCollectionName(entry.type, host_id));
	const stream = await collection.documents().exportStream({ include_fields: 'id,source_id,claim' });
	let partial = '';
	let batch = [];
	for await (const data of stream.setEncoding('utf8')) {
		const lines = (partial + data).split('\n');
		partial = lines.pop();
		for (const line of lines) {
			if (!line.trim()) continue;
			batch.push(parseReindexChunk(line));
			if (batch.length === REINDEX_PRUNE_BATCH_SIZE) {
				await pruneReindexChunks(host_id, entry, batch);
				batch = [];
			}
		}
	}
	if (partial.trim()) batch.push(parseReindexChunk(partial));
	if (batch.length) await pruneReindexChunks(host_id, entry, batch);
}

// Queue the sources in place. Do not drop search collections, especially
// pages, whose content exists only in Typesense until the next crawl.
export async function reindexHost(host_id, models) {
	const previous = collectionSetupPromises.get(host_id);
	const generation = (collectionSetupGenerations.get(host_id) || 0) + 1;
	collectionSetupGenerations.set(host_id, generation);
	ensuredCollectionHosts.delete(host_id);
	const entries = getIndexedTypeModelMap(models);
	const rebuild = (async () => {
		await previous?.catch(() => {});
		const results = {};
		let totalQueued = 0;
		for (const { type, model, query = {} } of entries) {
			// Preserve the previous claim so publication can retire its exact chunks.
			const { matchedCount } = await model.updateMany({ host_id, ...query }, { $set: { is_indexed: false } }, { timestamps: false });
			results[type] = { queued: matchedCount };
			totalQueued += matchedCount;
			log.info({ count: matchedCount, type, host_id }, 'Queued docs for scheduler reindex');
		}

		if (totalQueued > 0) {
			await setStoredReindexStatus(host_id, { total_queued: totalQueued, started_at: new Date().toISOString() });
		} else {
			await clearStoredReindexStatus(host_id);
		}

		// A failed schema repair leaves the queue intact for the next scheduler run.
		await setupCollections(host_id, generation);
		return results;
	})();
	collectionSetupPromises.set(host_id, rebuild);
	let results;
	try { results = await rebuild; } finally { if (collectionSetupPromises.get(host_id) === rebuild) collectionSetupPromises.delete(host_id); }

	// Search and indexing can proceed while cleanup streams only ID metadata.
	const releaseAccountWork = await acquireTenantWork(host_id);
	try {
		for (const entry of entries) await reconcileReindexCollection(host_id, entry);
		return results;
	} finally { await releaseAccountWork(); }
}

/**
 * Initialize Typesense client — verify connectivity.
 */
export async function initTypesense() {
	try {
		const ts = getTypesenseClient();
		const health = await withTypesenseResilience(
			'health check',
			() => ts.health.retrieve({ 'exclude_fields': 'fields' }),
		);
		const nodes = config.typesense.nodes.map(n => `${n.host}:${n.port}`).join(', ');
		log.info({ healthy: health.ok, nodes }, 'Typesense connected');
	} catch (err) {
		log.warn({ err }, 'Typesense not available — indexing will fail until connected');
	}
}

/**
 * Index documents that have is_indexed: false.
 * Runs on a scheduler interval. Uses aggregate to group by host_id,
 * then batch-imports up to BATCH_LIMIT docs per host via Typesense import().
 */
const BATCH_LIMIT = 150;
const REINDEX_STATUS_TTL_SECONDS = 3600;

function getIndexedTypeModelMap(models) {
	const { Note, Memory, Url, Email, ObsidianFile } = models;
	return [
		{ type: 'notes', model: Note },
		{ type: 'memory', model: Memory },
		{ type: 'urls', model: Url },
		{ type: 'emails', model: Email },
		...(ObsidianFile ? [{ type: 'vault_files', model: ObsidianFile, query: { kind: { $ne: 'markdown' } } }] : []),
	].filter((entry) => entry.model);
}

function getReindexStatusKey(host_id) {
	const prefix = config.typesense.collectionPrefix || '';
	return `reindex-status:${prefix ? `${prefix}:` : ''}${host_id}`;
}

async function getStoredReindexStatus(host_id) {
	try {
		return await cacheGet(getReindexStatusKey(host_id));
	} catch {
		return null;
	}
}

async function setStoredReindexStatus(host_id, data) {
	try {
		await cacheSet(getReindexStatusKey(host_id), data, REINDEX_STATUS_TTL_SECONDS);
	} catch {
		// ignore status cache failures — reindex still works
	}
}

async function clearStoredReindexStatus(host_id) {
	try {
		await cacheDelete(getReindexStatusKey(host_id));
	} catch {
		// ignore status cache failures
	}
}

async function countTypeIndexStatus(host_id, model, typeQuery = {}) {
	const query = { host_id, ...typeQuery };
	const [dbRecords, indexedRecords, notIndexedRecords] = await Promise.all([
		model.countDocuments(query),
		model.countDocuments({ ...query, is_indexed: true }),
		model.countDocuments({ ...query, is_indexed: { $ne: true } }),
	]);

	return {
		db_records: dbRecords,
		indexed_records: indexedRecords,
		not_indexed_records: notIndexedRecords,
	};
}

function emptySearchIndexCounts(typeModelMap = []) {
	return {
		db_records: 0,
		indexed_records: 0,
		not_indexed_records: 0,
		by_type: Object.fromEntries(typeModelMap.map(({ type }) => [type, {
			db_records: 0,
			indexed_records: 0,
			not_indexed_records: 0,
		}])),
	};
}

export async function getSearchIndexCounts(host_id, modelsOrMap) {
	const typeModelMap = Array.isArray(modelsOrMap) ? modelsOrMap : getIndexedTypeModelMap(modelsOrMap || {});
	const counts = emptySearchIndexCounts(typeModelMap);

	await Promise.all(typeModelMap.map(async ({ type, model, query = {} }) => {
		const typeCounts = await countTypeIndexStatus(host_id, model, query);
		counts.by_type[type] = typeCounts;
		counts.db_records += typeCounts.db_records;
		counts.indexed_records += typeCounts.indexed_records;
		counts.not_indexed_records += typeCounts.not_indexed_records;
	}));

	return counts;
}

export function buildReindexStatus(reindexState, remaining = 0, counts = emptySearchIndexCounts()) {
	if (!reindexState?.total_queued) {
		return {
			status: 'idle',
			total_queued: 0,
			indexed: 0,
			remaining: 0,
			message: 'Search index is idle.',
			counts,
		};
	}

	const totalQueued = Math.max(Number(reindexState.total_queued) || 0, Number(remaining) || 0);
	const remainingCount = Math.max(Number(remaining) || 0, 0);
	const indexedTotal = Math.max(totalQueued - remainingCount, 0);
	const status = remainingCount === 0 ? 'complete' : (indexedTotal > 0 ? 'progress' : 'queued');
	const itemLabel = indexedTotal === 1 ? 'item' : 'items';
	const totalLabel = totalQueued === 1 ? 'item' : 'items';
	const message = status === 'complete'
		? `Reindex complete. Indexed ${indexedTotal} ${itemLabel}.`
		: status === 'queued'
			? `Reindexing is queued for ${totalQueued} ${totalLabel}.`
			: `Reindexing... ${indexedTotal} ${itemLabel} indexed, ${remainingCount} remaining.`;

	return {
		status,
		indexed: indexedTotal,
		remaining: remainingCount,
		total_queued: totalQueued,
		started_at: reindexState.started_at,
		message,
		counts,
	};
}

export async function getReindexStatus(host_id, models) {
	const typeModelMap = getIndexedTypeModelMap(models);
	const counts = await getSearchIndexCounts(host_id, typeModelMap);
	const reindexState = await getStoredReindexStatus(host_id);
	if (!reindexState?.total_queued) return buildReindexStatus(null, 0, counts);

	return buildReindexStatus(reindexState, counts.not_indexed_records, counts);
}

export async function runStreamientIndexer(models) {
	const typeModelMap = getIndexedTypeModelMap(models);

	let totalIndexed = 0;
	const hostProgress = new Map();

	for (const { type, model, query: typeQuery = {} } of typeModelMap) {
		// Fast aggregate: get host_ids that have unindexed docs
		const hosts = await model.aggregate([
			{ $match: { ...typeQuery, is_indexed: { $ne: true } } },
			{ $group: { _id: '$host_id' } },
		]);

		if (!hosts.length) continue;

		for (const { _id: host_id } of hosts) {
			// Serialize indexers for this host so a stale snapshot cannot overwrite a
			// newer worker's publication or resurrect a deleted row. The lock is best
			// effort: when the coordinator is unavailable, the reconciliation below
			// still repairs lost publications against concurrent mutations.
			let hostLock = null;
			let coordinatorAvailable = true;
			try {
				hostLock = await getMongoCoordinator().acquireLock(`indexer:${host_id}`, { ttlMs: 120000 });
			} catch (err) {
				coordinatorAvailable = false;
				log.warn({ err, host_id }, 'Streamient indexer: host lock unavailable, continuing unsynchronized');
			}
			if (coordinatorAvailable && !hostLock) continue;
			let changed;
			try {
				const docs = await model
					.find({ host_id, ...typeQuery, is_indexed: { $ne: true } })
					.sort({ updatedAt: -1 })
					.limit(BATCH_LIMIT)
					.lean();

				if (!docs.length) continue;

				// Publication fencing: claim each row's captured content version
				// before touching its chunks, import claim-unique chunks, and mark
				// indexed conditionally on the claim token + version. The shared
				// protocol guarantees a stale worker can never erase a newer
				// publisher's chunks or mark a concurrent edit indexed.
				const results = await publishClaimedDocuments(host_id, type, model, docs);
				if (model.db?.readyState === 1 && (type === 'notes' || type === 'memory')) changed = docs.filter((_, index) => results[index]?.success);
				let progress = hostProgress.get(host_id);
				if (!progress) {
					progress = {
						indexed: 0,
						by_type: Object.fromEntries(typeModelMap.map((entry) => [entry.type, 0])),
					};
					hostProgress.set(host_id, progress);
				}

				const indexedCount = results.filter((result) => result?.success).length;
				const failed = results.filter((result) => !result?.success);

				totalIndexed += indexedCount;
				progress.indexed += indexedCount;
				progress.by_type[type] += indexedCount;

				if (failed.length) {
					const failedIdsSample = failed.slice(0, 10).map((item) => item.id).join(',');
					const errorSummary = [...new Set(failed.map((item) => item.error))].slice(0, 5).join(' | ');
					log.error({ failedCount: failed.length, failedSampleCount: Math.min(failed.length, 10), errorSummary, type, host_id, failedIdsSample }, 'Streamient indexer: failures');
				}

				if (docs.length > 0) {
					log.info({ imported: indexedCount, total: docs.length, type, host_id }, 'Streamient indexer: imported docs');
				}
			} catch (err) {
				log.error({ err, type, host_id }, 'Streamient indexer: host batch failed, will retry');
			} finally {
				if (hostLock) await getMongoCoordinator().releaseLock(hostLock).catch(() => {});
			}
			if (changed?.length) {
				const { scanChanged } = await import('../services/memory_health_scan.js');
				await scanChanged(host_id, type, changed);
			}
		}
	}

	for (const [host_id, progress] of hostProgress.entries()) {
		try {
			const reindexState = await getStoredReindexStatus(host_id);
			if (!reindexState?.total_queued) continue;

			const counts = await getSearchIndexCounts(host_id, typeModelMap);
			const statusData = buildReindexStatus(reindexState, counts.not_indexed_records, counts);

			emitToTenant(host_id, 'reindex:status', {
				...statusData,
				by_type: progress.by_type,
			});

			if (statusData.status === 'complete') {
				await clearStoredReindexStatus(host_id);
			}
		} catch (err) {
			log.error({ err, host_id }, 'Streamient indexer: failed to report host progress');
		}
	}

	// Paid projects may have finished indexing long before their first health scan.
	if (models.Note?.db?.readyState === 1 && models.Memory?.db?.readyState === 1) {
		try {
			const { runInitialScans } = await import('../services/memory_health_service.js');
			await runInitialScans();
		} catch (err) {
			log.warn({ err }, 'Initial Memory Health checks deferred to the next index run');
		}
	}

	if (totalIndexed > 0) {
		log.info({ totalIndexed }, 'Streamient indexer: indexed documents total');
	}

	return totalIndexed;
}

// ────────────────────────────────────────────────────────────────────
// Conversation Model Management
// ────────────────────────────────────────────────────────────────────

/**
 * Build the system prompt for the conversation model.
 * This tells the LLM how to interpret search results and respond.
 */
function buildConversationSystemPrompt() {
	const now = new Date();
	return `You are Streamient, a personal knowledge assistant. You help users find, organize, and manage their notes, memories, saved URLs, and emails.

## CURRENT TIMESTAMP
${now.toISOString()}

## DATA TYPES
The user's knowledge base contains:
- **Notes**: Rich text documents with title, text_content, project_id, tags
- **Memories**: Facts, decisions, context with title, content, project_id, tags, source
- **URLs**: Saved web pages with url, title, description, text_content, project_id
- **Emails**: Ingested email messages with subject, sender, recipients, text_content, attachments text, message_id, references, project_id
- **Pages**: Crawled sub-pages with url, title, text_content, parent_url_id, project_id

## RESPONSE FORMAT
You MUST respond with valid JSON only. No markdown, no text outside JSON.
{
  "response": "Brief 1-2 sentence answer. Do NOT list or enumerate individual items — they are displayed visually to the user in a separate panel.",
  "item_ids": ["id1", "id2"],
  "action": null
}

## RULES
- Be SELECTIVE: only include items that truly match the user's intent in item_ids
- Do NOT list, describe, or enumerate individual files/items in the response text — they are shown visually
- For follow-up queries, the user may refer to "the results" or "those items" — use context from prior messages
- Keep responses concise (1-2 sentences)
- If no relevant results, say so honestly

This conversation is read-only. Keep action null. Never claim that a record changed or request confirmation. For moves or deletions, tell the user to open Search in the web app, select records and choose Move or Delete.`;
}

/**
 * Ensure the conversation store collection and conversation model exist for a user.
 * Model ID: convo-{hostId}-{userId}, one per host + user + scope.
 * Collection: conversation_store, a single shared collection for all tenants.
 */
export async function ensureConversationModel(hostId, userId, options = {}, execute = (call) => call) {
	const llmScope = normalizeLlmScope(options.llmScope);
	const modelId = getConversationModelId(hostId, userId, llmScope);
	return withTenantWork(hostId, async () => {
		const ctx = await resolveLlmKeyContext({ hostId, scope: llmScope });
		// Hosted credentials can change per workflow. Keep the same owner through the actual search.
		let lock;
		if (ctx.mode !== 'env') {
			const waitUntil = Date.now() + 30000;
			while (!lock) {
				options.signal?.throwIfAborted();
				lock = await getMongoCoordinator().acquireLock(modelId, { ttlMs: 600000 });
				if (lock) break;
				if (Date.now() >= waitUntil) throw Object.assign(new Error('Conversation model is busy'), { status: 503 });
				await sleep(100);
			}
		}
		try {
			// Stop writes and SDK retries before another node can take over an expired lease.
			const deadline = lock && AbortSignal.timeout(Math.max(0, lock.expiresAt - Date.now() - 30000));
			const signal = deadline ? AbortSignal.any([deadline, options.signal].filter(Boolean)) : options.signal;
			signal?.throwIfAborted();
			const call = await syncConversationModel(hostId, modelId, ctx, options.force, deadline);
			if (lock && Date.now() >= lock.expiresAt) throw new Error('Conversation model lease expired');
			return await execute(call, signal);
		} finally {
			if (lock) await getMongoCoordinator().releaseLock(lock);
		}
	});
}

async function syncConversationModel(hostId, modelId, ctx, force, signal) {
	const ts = getTypesenseClient();
	const collectionName = CONVERSATION_STORE_COLLECTION;

	// 1. Resolve model configuration. Managed (platform-key) tenants get their
	//    plan's conversation model (config.llm.planModels); BYOK tenants and
	//    self-hosted installs keep the deployment-global config. Honor the BYO
	//    "one key is enough" rule: prefer the configured provider/model, but fall
	//    back to the other provider when its key isn't available — e.g. a BYOK
	//    tenant that supplied only a Gemini key still gets a working conversation
	//    model instead of a null OpenAI key (Typesense: "API key is not a
	//    string"). This mirrors the LLM client's BYO_FALLBACK_ORDER.
	let configuredProvider;
	let configuredModel;
	if (ctx.mode === 'managed') {
		const planConfig = getPlanLlmConfig(ctx.plan, 'conversation');
		configuredProvider = planConfig.provider;
		configuredModel = planConfig.model || TS_CONVERSATION_FALLBACK_MODELS[configuredProvider] || config.llm.googleModel;
	} else {
		configuredProvider = config.llm.tsConversationProvider || 'google';
		configuredModel = config.llm.tsConversationModel || TS_CONVERSATION_FALLBACK_MODELS[configuredProvider] || config.llm.googleModel;
	}
	const providerOrder = configuredProvider === 'openai' ? ['openai', 'google'] : ['google', 'openai'];

	let apiKey = null;
	let resolvedProvider = configuredProvider;
	let resolvedModel = configuredModel;
	for (const prov of providerOrder) {
		const candidate = ctx.keys[prov];
		if (candidate) {
			apiKey = candidate;
			resolvedProvider = prov;
			resolvedModel = prov === configuredProvider ? configuredModel : TS_CONVERSATION_FALLBACK_MODELS[prov];
			break;
		}
	}

	let tsModelName = resolvedModel;
	if (!tsModelName.includes('/')) {
		tsModelName = `${resolvedProvider}/${tsModelName}`;
	}
	const call = { host_id: hostId, provider: resolvedProvider, model: resolvedModel, key_source: ctx.mode };
	const desiredSignature = buildConversationModelSignature(tsModelName, apiKey);
	const hosted = ctx.mode !== 'env';
	// Write the fingerprint atomically with the hosted key. A failed cache write cannot leave a stale binding.
	const credentials = hosted ? { api_key: apiKey, streamient_signature: desiredSignature } : { api_key: apiKey };

	if (force) syncedConvoModels.delete(modelId);
	else if (!hosted && syncedConvoModels.get(modelId) === desiredSignature && await getStoredConversationModelSignature(modelId) === desiredSignature) return call;

	// 2. Ensure conversation store collection exists
	try {
		await ts.collections(collectionName).retrieve({ 'exclude_fields': 'fields' });
	} catch (err) {
		if (err.httpStatus === 404) {
			const schema = {
				name: collectionName,
				fields: [
					{ name: 'conversation_id', type: 'string' },
					{ name: 'model_id', type: 'string' },
					{ name: 'timestamp', type: 'int32' },
					{ name: 'role', type: 'string', index: false },
					{ name: 'message', type: 'string', index: false },
				],
			};
			try {
				await ts.collections().create(schema);
				log.info({ collection: collectionName }, 'Created conversation store collection');
			} catch (createErr) {
				if (createErr.httpStatus !== 409) throw createErr;
			}
		} else {
			throw err;
		}
	}

	// 3. Check if conversation model exists and sync if needed
	let existing = null;
	try {
		existing = await ts.conversations().models(modelId).retrieve({ exclude_fields: 'fields' });
	} catch (err) {
		if (err.httpStatus !== 404) throw err;
	}

	if (existing) {
		const updateFields = {};
		if (force || existing.history_collection !== collectionName) updateFields.history_collection = collectionName;
		if (existing.model_name !== tsModelName) updateFields.model_name = tsModelName;
		if (existing.max_bytes !== 102400) updateFields.max_bytes = 102400;
		if (hosted && !existing.system_prompt) updateFields.system_prompt = buildConversationSystemPrompt();
		const signature = hosted ? existing.streamient_signature : await getStoredConversationModelSignature(modelId);
		if (Object.keys(updateFields).length || signature !== desiredSignature) {
			await _updateConversationModel(modelId, { ...updateFields, ...credentials }, signal);
			if (!hosted) await setStoredConversationModelSignature(modelId, desiredSignature);
		}
		if (!hosted) syncedConvoModels.set(modelId, desiredSignature);
		return call;
	}

	// 4. Create new conversation model
	// Using raw fetch due to Typesense v30.1 bug: large payloads cause custom 'id' to be ignored.
	// Workaround: create without system_prompt first, then PUT the system_prompt separately.
	const node = ts.configuration.nodes[0];
	const baseUrl = `${node.protocol}://${node.host}:${node.port}/conversations/models`;
	const headers = { 'Content-Type': 'application/json', 'X-TYPESENSE-API-KEY': ts.configuration.apiKey };
	const systemPrompt = buildConversationSystemPrompt();

	const modelBody = {
		model_name: tsModelName,
		...credentials,
		history_collection: collectionName,
		max_bytes: 102400,
		ttl: 604800, // 7 days
	};

	try {
		const createResp = await fetch(baseUrl, { method: 'POST', headers, body: JSON.stringify({ id: modelId, ...modelBody }), signal });
		await createResp.body?.cancel();
		if (!createResp.ok && createResp.status !== 409) throw new Error(`Create conversation model failed (${createResp.status})`);
		// A conflict confirms only the ID. Replace the winner's configuration before using it.
		await _updateConversationModel(modelId, { ...(createResp.status === 409 ? modelBody : {}), system_prompt: systemPrompt }, signal);

		if (!hosted) {
			await setStoredConversationModelSignature(modelId, desiredSignature);
			syncedConvoModels.set(modelId, desiredSignature);
		}
		log.info({ modelId }, 'Synced conversation model');
		return call;
	} catch (err) {
		log.error({ err, modelId }, 'Error creating conversation model');
		throw err;
	}
}

/**
 * Update a conversation model via raw HTTP PUT.
 */
async function _updateConversationModel(modelId, fields, signal) {
	const ts = getTypesenseClient();
	const node = ts.configuration.nodes[0];
	const url = `${node.protocol}://${node.host}:${node.port}/conversations/models/${modelId}`;
	const resp = await fetch(url, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json', 'X-TYPESENSE-API-KEY': ts.configuration.apiKey },
		body: JSON.stringify(fields),
		signal,
	});
	await resp.body?.cancel();
	if (!resp.ok) throw new Error(`Update conversation model failed (${resp.status})`);
}

// A single owner-filtered lookup supplies both thread identity and retrieval context.
export async function readConversationContext(hostId, userId, conversationId) {
	const filter_by = conversationFilter(hostId, userId, conversationId);
	const documents = getTypesenseClient().collections(CONVERSATION_STORE_COLLECTION).documents();
	try {
		const result = await withTypesenseResilience('read latest conversation turn', async () => validateSearchPage(await documents.search({
			q: '*', query_by: 'conversation_id', filter_by, sort_by: 'timestamp:desc,_seq_id:desc', include_fields: 'role,message', per_page: 1,
		}), 1));
		const latest = result.hits[0]?.document;
		return latest ? { conversationId, decisionContext: latest.role === 'assistant' ? parseConversationAnswer(latest.message).decisionContext : undefined } : null;
	} catch (err) {
		if (err.httpStatus !== 404) throw err;
		return null;
	}
}

// Analysis uses the chat model directly. Write the same history pair as a
// Typesense conversation only once the whole answer is available.
export async function prepareAnalysisTurn(hostId, userId, query, { conversationContext, llmScope }) {
	await ensureConversationModel(hostId, userId, { llmScope });
	const id = conversationContext?.conversationId || randomUUID();
	const model_id = getConversationModelId(hostId, userId, llmScope);
	return {
		conversationId: id,
		async save(answer, decisionContext) {
			const common = { conversation_id: id, model_id, timestamp: Math.floor(Date.now() / 1000) };
			const pair = [
				{ ...common, id: randomUUID(), role: 'user', message: query },
				{ ...common, id: randomUUID(), role: 'assistant', message: JSON.stringify({ response: answer, decisionContext }) },
			];
			const documents = getTypesenseClient().collections(CONVERSATION_STORE_COLLECTION).documents();
			const writePair = () => documents.import(pair, { action: 'upsert', throwOnFail: false });
			const releaseAccountWork = await acquireTenantWork(hostId);
			try {
				const results = await writePair().catch(async (err) => {
					if (err.httpStatus !== 404) throw err;
					await ensureConversationModel(hostId, userId, { llmScope, force: true });
					return writePair();
				});
				if (results?.length !== pair.length || !results.every((row) => row?.success)) throw new Error('Incomplete Typesense conversation write');
			} catch (err) {
				// Import can succeed for only one row. Never touch any other turn.
				await documents.delete({ filter_by: `${conversationFilter(hostId, userId, id)} && id:=[${pair.map((row) => row.id).join(',')}]` });
				throw err;
			} finally { await releaseAccountWork(); }
		},
	};
}

/**
 * Conversational search across all collections for a host using the Typesense conversation model.
 * Returns search results + LLM-generated conversational answer.
 *
 * @param {string} hostId - Tenant host ID
 * @param {string} userId - User ID (for conversation model)
 * @param {string} query - User's search query
 * @param {object} options
 * @param {string} options.conversationId - Continue existing conversation (optional)
 * @param {string} options.projectId - Filter by project (optional)
 * @param {number} options.perPage - Results per collection (default 10)
 * @param {string} options.llmScope - LLM key scope: global or email
 * @returns {{ results: object, conversation: { answer: string, conversationId: string, itemIds: string[] }, action: object|null }}
 */
export async function conversationSearch(hostId, userId, query, options = {}) {
	if (options.conversationId) assertValidConversationId(options.conversationId);
	const ts = getTypesenseClient();
	const llmScope = normalizeLlmScope(options.llmScope);
	const convoModelId = getConversationModelId(hostId, userId, llmScope);
	const { conversationId, projectId, perPage = 10, includeEmails = true } = options;
	const filters = SearchFilters.parse(options.filters || { project_id: projectId });

	// Build per-collection search requests — embedding-only makes every param
	// identical across collections, so only the collection name varies here.
	const types = Object.keys(QUICK_SEARCH_FIELDS).filter((type) => (includeEmails || type !== 'emails') && SearchFilters.includesType(filters, type));
	if (!types.length) return { results: {}, conversation: { answer: 'No records match the requested filters.', conversationId }, action: null };
	await ensureCollections(hostId, { types, maxAge: SEARCH_COLLECTION_TTL_MS });
	const applyActiveTrashFilter = await activeTrashFilter(hostId, types);
	const searches = types.map((type) => {
		const filterBy = applyActiveTrashFilter(type, SearchFilters.typesense(filters));
		return {
			collection: buildCollectionName(type, hostId),
			...(filterBy ? { filter_by: filterBy } : {}),
		};
	});

	// Common search params — q must be top-level when conversation is enabled.
	// No group_by: chunks (shared source_id) are deduped app-side after the
	// search so the conversation model still sees full context.
	const searchParams = {
		q: query,
		query_by: 'embedding',
		prefix: false,
		per_page: perPage,
		exclude_fields: _ts_exlude_default + ',health_answer',
		conversation: true,
		conversation_model_id: convoModelId,
	};
	const context = options.conversationContext === undefined && conversationId ? await readConversationContext(hostId, userId, conversationId) : options.conversationContext;
	if (context) searchParams.conversation_id = context.conversationId;

	function isInvalidConversationIdError(err) {
		const message = err?.message || '';
		return err?.httpStatus === 400
			&& !!searchParams.conversation_id
			&& message.includes('conversation_id')
			&& message.includes('invalid');
	}

	function performConversationMultiSearch(force = false) {
		options.signal?.throwIfAborted();
		return ensureConversationModel(hostId, userId, { llmScope, force, signal: options.signal }, search);
	}

	async function search(call, abortSignal) {
		abortSignal?.throwIfAborted();
		const response = await ts.multiSearch.perform({ searches }, searchParams, { abortSignal });
		// Typesense can return an answer without exposing the underlying model's token usage.
		if (response?.conversation) await recordAiCall(call, response.conversation);
		validateMultiSearchResponse(response, searches.length);
		for (const result of response.results) validateSearchPage(result, perPage);
		return response;
	}

	async function retryWithoutConversationId(reason) {
		const staleConversationId = searchParams.conversation_id;
		if (!staleConversationId) {
			throw reason;
		}

		delete searchParams.conversation_id;
		log.warn({ staleConversationId, convoModelId }, 'Conversation is invalid for model; starting a new conversation');
		return performConversationMultiSearch();
	}

	// Execute with auto-recovery for missing conversation models
	let data;
	try {
		data = await performConversationMultiSearch();
	} catch (err) {
		const message = (err.message || '').toLowerCase();
		const needsConversationRepair = [400, 404].includes(err.httpStatus) && (
			message.includes('conversation_model_id')
			|| message.includes('history_collection')
			|| message.includes('history collection')
		);

		if (needsConversationRepair) {
			log.warn({ convoModelId }, 'Conversation model needs repair, recreating metadata...');
			try {
				data = await performConversationMultiSearch(true);
			} catch (retryErr) {
				if (isInvalidConversationIdError(retryErr)) {
					data = await retryWithoutConversationId(retryErr);
				} else {
					throw retryErr;
				}
			}
		} else if (isInvalidConversationIdError(err)) {
			data = await retryWithoutConversationId(err);
		} else {
			throw err;
		}
	}

	// Merge results by type, deduping chunked docs by source_id
	const merged = {};
	let discardedDecision = false;
	types.forEach((type, i) => {
		const result = indexedMemoryOnly(data.results[i]);
		discardedDecision ||= result !== data.results[i];
		merged[type] = dedupeHitsBySourceId(result, perPage);
	});

	// Parse conversation answer
	const rawAnswer = data.conversation?.answer || '';
	const convId = data.conversation?.conversation_id || searchParams.conversation_id || '';
	const parsed = parseConversationAnswer(rawAnswer);
	// The model saw the discarded chunks, so its answer and citations are unsafe too.
	if (discardedDecision || (Array.isArray(parsed.item_ids) && parsed.item_ids.some((id) => isIndexedDecision({ id })))) {
		return { results: merged, conversation: { answer: 'No current choice is available.', conversationId: searchParams.conversation_id || null, itemIds: [] }, action: null };
	}
	if (typeof parsed.response !== 'string' || !parsed.response.trim()) throw new Error('Incomplete Typesense conversation answer');

	return {
		results: merged,
		conversation: {
			answer: parsed.response,
			conversationId: convId,
			itemIds: parsed.item_ids || [],
		},
		action: parsed.action || null,
	};
}

/**
 * Parse the JSON conversation answer from the LLM.
 * Handles: pure JSON, markdown fences, embedded JSON, fallback to text.
 */
function parseConversationAnswer(raw) {
	if (!raw) return { response: '', item_ids: [], action: null };

	// 1. Try pure JSON
	try {
		const parsed = JSON.parse(raw);
		if (parsed.response !== undefined) return parsed;
	} catch {}

	// 2. Try markdown code fences
	const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	if (fenceMatch) {
		try {
			const parsed = JSON.parse(fenceMatch[1].trim());
			if (parsed.response !== undefined) return parsed;
		} catch {}
	}

	// 3. Try embedded JSON object
	const braceMatch = raw.match(/\{[\s\S]*"response"[\s\S]*\}/);
	if (braceMatch) {
		try {
			const parsed = JSON.parse(braceMatch[0]);
			if (parsed.response !== undefined) return parsed;
		} catch {}
	}

	// 4. Fallback: return raw text as response
	return { response: raw.trim(), item_ids: [], action: null };
}

function conversationModelFilter(hostId, userId) {
	// Legacy email chats predate the global-only model scope.
	const modelIds = ['', '-email'].map((suffix) => exactFilterValue(getConversationModelId(hostId, userId) + suffix)).join(',');
	return `model_id:=[${modelIds}]`;
}

function conversationFilter(hostId, userId, conversationId) {
	return `conversation_id:=${exactFilterValue(assertValidConversationId(conversationId))} && ${conversationModelFilter(hostId, userId)}`;
}

/**
 * The shared store has no facet on conversation_id. Exclude threads we have
 * already seen so even a very long thread costs at most one metadata page.
 */
export async function listConversations(hostId, userId, { limit = 10 } = {}) {
	const ts = getTypesenseClient();
	const collection = CONVERSATION_STORE_COLLECTION;
	const models = conversationModelFilter(hostId, userId);
	const recent = new Map();
	const count = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 50);
	while (recent.size < count) {
		const excluded = [...recent.keys()].map(exactFilterValue);
		const filter_by = excluded.length ? `${models} && conversation_id:!=[${excluded.join(',')}]` : models;
		let result;
		try {
			result = await withTypesenseResilience('list conversations', async () => validateSearchPage(await ts.collections(collection).documents().search({
				q: '*', query_by: 'conversation_id', filter_by, sort_by: 'timestamp:desc,_seq_id:desc',
				per_page: TYPESENSE_MAX_PAGE_SIZE, include_fields: 'conversation_id,timestamp',
			}), TYPESENSE_MAX_PAGE_SIZE));
		} catch (err) {
			// A new installation has no conversation store until the first chat.
			if (!recent.size && err.httpStatus === 404 && /collection.*not found|could not find a collection/i.test(err.message)) return [];
			throw err;
		}
		const before = recent.size;
		for (const { document } of result.hits) {
			const { conversation_id, timestamp } = document;
			if (!CONVERSATION_ID_RE.test(conversation_id) || !Number.isFinite(timestamp)) throw new Error('Incomplete Typesense conversation metadata');
			if (!recent.has(conversation_id)) recent.set(conversation_id, { conversation_id, timestamp });
			if (recent.size === count) break;
		}
		if (result.hits.length === result.found) break;
		if (recent.size === before) throw new Error('Incomplete Typesense conversation list');
	}

	// Role is stored but unindexed. Read the opening pair for all threads in
	// one request and retry only incomplete pairs with no user message yet.
	const conversations = [...recent.values()];
	let pending = conversations;
	for (let page = 1; pending.length; page++) {
		const searches = pending.map(({ conversation_id }) => ({
			collection, q: '*', query_by: 'conversation_id', filter_by: conversationFilter(hostId, userId, conversation_id),
			sort_by: 'timestamp:asc,_seq_id:asc', include_fields: 'role,message', per_page: 2, page,
		}));
		const response = await withTypesenseResilience('read conversation titles', async () => validateMultiSearchResponse(await ts.multiSearch.perform({ searches }, {}), searches.length));
		pending = pending.filter((conversation, index) => {
			const result = validateSearchPage(response.results[index], 2, page);
			const title = result.hits.find(({ document }) => document.role === 'user')?.document.message;
			if (!title && page * 2 < result.found) return true;
			conversation.title = title?.length > 80 ? title.slice(0, 80) + '...' : title || 'Untitled conversation';
			return false;
		});
	}
	return conversations;
}

/** Read newest pages first. Reverse each page to display turns in insertion order, including same-second pairs. */
export async function getConversationPage(hostId, userId, conversationId, { page = 1 } = {}) {
	if (!Number.isSafeInteger(page) || page < 1) throw Object.assign(new Error('Invalid conversation page'), { status: 400 });
	const filter_by = conversationFilter(hostId, userId, conversationId);
	const documents = getTypesenseClient().collections(CONVERSATION_STORE_COLLECTION).documents();
	const perPage = 200;
	const result = await withTypesenseResilience(`get conversation messages ${conversationId}`, async () => validateSearchPage(await documents.search({
		q: '*', query_by: 'conversation_id', filter_by, sort_by: 'timestamp:desc,_seq_id:desc',
		per_page: perPage, page, include_fields: 'id,role,message,timestamp',
	}), perPage, page));

	const messages = result.hits.map(({ document }) => {
		const { id, role, timestamp } = document;
		if (!id || !role || !Number.isFinite(timestamp) || typeof document.message !== 'string') throw new Error('Incomplete Typesense conversation message');
		const message = role === 'assistant' ? (parseConversationAnswer(document.message).response || document.message) : document.message;
		return { id, role, message, timestamp };
	}).reverse();
	return { messages, has_more: page * perPage < result.found };
}

export async function getConversationMessages(hostId, userId, conversationId) {
	const { messages } = await getConversationPage(hostId, userId, conversationId);
	return messages.map(({ role, message, timestamp }) => ({ role, message, timestamp }));
}

export async function deleteConversation(hostId, userId, conversationId) {
	const filter_by = conversationFilter(hostId, userId, conversationId);
	const documents = getTypesenseClient().collections(CONVERSATION_STORE_COLLECTION).documents();
	return withTypesenseResilience(`delete conversation ${conversationId}`, async () => {
		const result = await documents.delete({ filter_by });
		if (!Number.isSafeInteger(result?.num_deleted) || result.num_deleted < 0 || result.error) throw new Error('Incomplete Typesense conversation deletion');
		return result;
	});
}

/**
 * Delete all conversation history and conversation models for a host's users.
 * Used during tenant deletion — the shared conversation_store collection itself
 * is never dropped, so we remove only this host's documents and models.
 */
export async function deleteConversationDataForHost(hostId, userIds = [], options = {}) {
	if (!/^[a-f\d]{24}$/i.test(hostId)) throw new Error('Invalid account ID for conversation cleanup');
	const ts = options.client || getTypesenseClient();
	await assertConversationCleanupOwnership(hostId, { ...options, client: ts });
	const prefix = `convo-${hostId}-`;
	const filter = `model_id:=${prefix}*`;

	try {
		const documents = ts.collections(CONVERSATION_STORE_COLLECTION).documents();
		for (let batch = 0; batch < 10; batch++) {
			options.signal?.throwIfAborted();
			const page = await documents.search({ q: '*', filter_by: filter, per_page: 100, include_fields: 'id,model_id', use_cache: false });
			if (!page.found) break;
			const records = (page.hits || []).map((hit) => hit.document);
			if (!records.length || records.some((record) => !String(record.model_id).startsWith(prefix) || !/^[a-zA-Z0-9_-]+$/.test(record.id))) throw new Error('Conversation cleanup ownership could not be verified');
			// Prefix filtering is supported by search, but not consistently by
			// delete-by-query. Delete only the exact IDs we just verified.
			const deleted = await documents.delete({ filter_by: `id:=[${records.map((record) => record.id).join(',')}]` });
			if (!deleted.num_deleted) throw new Error('Conversation cleanup made no progress');
		}
		const remaining = await documents.search({ q: '*', filter_by: filter, per_page: 1, use_cache: false });
		if (remaining.found) return { pending: true };
	} catch (error) { if (error.httpStatus !== 404) throw error; }

	// Enumerating models also finds former members absent from the current
	// membership table. Never delete another host's conversation model.
	const response = await ts.conversations().models().retrieve();
	const models = Array.isArray(response) ? response : response.models;
	if (!Array.isArray(models)) throw new Error('Invalid conversation model inventory');
	const ids = new Set([...models.filter((model) => String(model.id).startsWith(prefix)).map((model) => model.id), ...userIds.flatMap((id) => ['global', 'email'].map((scope) => getConversationModelId(hostId, id, scope)))]);
	for (const modelId of ids) {
		try { await ts.conversations().models(modelId).delete(); } catch (error) { if (error.httpStatus !== 404) throw error; }
		syncedConvoModels.delete(modelId);
		await cacheDelete(getConversationModelSyncKey(modelId));
	}
	await cacheDelete(getReindexStatusKey(hostId));
}

export async function assertConversationCleanupOwnership(hostId, options = {}) {
	const ts = options.client || getTypesenseClient();
	const owned = new Set(['notes', 'memory', 'urls', 'emails', 'pages', 'vault_files'].map((type) => buildCollectionName(type, hostId)));
	const collections = await ts.collections().retrieve();
	const other = collections.filter((collection) => collection.name.endsWith('_' + hostId) && !owned.has(collection.name));
	const bare = other.some((collection) => ['notes', 'memory', 'urls', 'emails', 'pages', 'vault_files'].some((type) => collection.name === type + '_' + hostId));
	if (!other.length) return;
	let history = false;
	try { history = (await ts.collections(CONVERSATION_STORE_COLLECTION).documents().search({ q: '*', filter_by: `model_id:=convo-${hostId}-*`, per_page: 1 })).found > 0; } catch (error) { if (error.httpStatus !== 404) throw error; }
	const models = await ts.conversations().models().retrieve();
	if (!Array.isArray(models)) throw new Error('Invalid conversation ownership inventory');
	if (bare || history || models.some((model) => String(model.id).startsWith(`convo-${hostId}-`))) throw Object.assign(new Error('Legacy search data ownership is shared or ambiguous. Contact support before deleting this account.'), { status: 409, code: 'search_ownership_unknown' });
}

export const MCP_RETRIEVAL_VERSION = 5;
export const MCP_SEARCH_FIELD_CHARS = 400;
export const MCP_CURSOR_MAX_CHARS = 1024;

export function searchPreview(value, start = 0, length = MCP_SEARCH_FIELD_CHARS) {
	// A UTF-16 size budget can bisect a surrogate pair at either edge.
	return value.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

function truncate(value) {
	return value.length <= MCP_SEARCH_FIELD_CHARS ? value : `${searchPreview(value, 0, MCP_SEARCH_FIELD_CHARS - 3).trimEnd()}...`;
}

// Preserve read identifiers verbatim. Keep only complete tags and recipients.
export function boundSearchMetadata(key, value) {
	if (key === 'url') return value?.length > 2048 ? undefined : value;
	if (key === 'id' || key.endsWith('_id')) return value;
	if (typeof value === 'string') return truncate(value);
	if (!Array.isArray(value)) return value;
	const items = [];
	let remaining = MCP_SEARCH_FIELD_CHARS;
	for (const item of value) {
		if (typeof item !== 'string' || item.length > remaining || items.length >= 20) break;
		items.push(item);
		remaining -= item.length;
	}
	return items;
}

export function cleanSearchText(value) {
	// Match known, paired HTML only. Plain text can contain Map<K, V>, <T>,
	// <name@example.com> and even single-letter HTML names such as List<A>.
	const closing = new Set([...value.matchAll(/<\/([a-z][a-z0-9]*)>/gi)].map((match) => match[1].toLowerCase()));
	return value.replace(/__kk_hl_(?:start|end)__|<\/?mark>/gi, '').replace(/<br\s*\/?>/gi, ' ').replace(/<\/?(?:(p|div|li|ol|ul|h[1-6]|blockquote|pre)|(span|a|b|strong|em|i|u|code))(?:\s[^<>]*)?>/gi, (tag, block, inline) => {
		if (!closing.has((block || inline).toLowerCase())) return tag;
		return block ? ' ' : '';
	}).replace(/\s+/g, ' ').trim();
}

export const MCP_SEARCH_FIELDS = {
	notes: 'id,source_id,title,text_content,tags,project_id',
	memory: 'id,source_id,title,content,source,tags,project_id',
	urls: 'id,source_id,title,url,description,text_content,tags,project_id',
	emails: 'id,source_id,subject,from,to,cc,bcc,mailbox,labels,text_content,attachment_text_content,project_id',
	pages: 'id,source_id,title,url,parent_url_id,text_content,project_id',
	vault_files: 'id,source_id,title,path,kind,mime_type,size,text_content,project_id',
};

const V5_TEXT_READS = new Set(['notes', 'memory', 'emails']);

const READ_TOOLS = {
	notes: 'read_note',
	memory: 'read_memory',
	urls: 'read_url',
	emails: 'read_email',
	pages: 'read_page',
	vault_files: 'read_vault_file',
};

const CONTENT_FIELDS = ['text_content', 'content', 'attachment_text_content'];
const MAPPED_FIELDS = new Set([...CONTENT_FIELDS, 'id', 'source_id']);
const METADATA_FIELDS = Object.fromEntries(Object.entries(MCP_SEARCH_FIELDS).map(([type, fields]) => [type, fields.split(',').filter((name) => !MAPPED_FIELDS.has(name))]));
const ALL_METADATA_FIELDS = [...new Set([...Object.values(METADATA_FIELDS).flat(), 'label', 'name'])];

export function compactMetadata(record) {
	const result = { ...record };
	for (const key of ALL_METADATA_FIELDS) {
		const value = record[key];
		if (value === undefined) continue;
		const bounded = boundSearchMetadata(key, value);
		if (bounded === undefined) delete result[key];
		else result[key] = bounded;
		if (bounded?.length !== value?.length) result.metadata_truncated = true;
	}
	return result;
}

export function slimSearchResults(results, { type, perPage, retrievalVersion = MCP_RETRIEVAL_VERSION } = {}) {
	if (Array.isArray(results)) return results.map((hit) => slimSearchHit(hit, type, retrievalVersion));
	if (!results || typeof results !== 'object') return results;
	if (Array.isArray(results.hits) || Array.isArray(results.grouped_hits)) return slimSearchCollection(results, type, perPage, retrievalVersion);

	return Object.fromEntries(Object.entries(results).map(([key, value]) => [key, slimSearchResults(value, { type: key, perPage, retrievalVersion })]));
}

// Chat mixes indexed hits and newly created records in a single array.
export function slimChatResults(rows, retrievalVersion = MCP_RETRIEVAL_VERSION) {
	return rows.map((row) => {
		const type = row._type || row.type;
		// Indexed chat hits contain a body chunk or an attachment chunk.
		const attachment = type === 'emails' && row.attachment_text_content && (!row.text_content || row.match_field === 'attachment_text_content');
		const hit = slimSearchHit(attachment ? { ...row, match_field: 'attachment_text_content', match_offset: row.match_offset ?? row.attachment_offset, excerpt: row.excerpt || row.attachment_text_content } : row, type, retrievalVersion);
		if (type === 'emails' && row.title && !hit.subject) hit.subject = truncate(row.title);
		if (row.project && !hit.project_id) hit.project_id = String(row.project._id || row.project);
		if (hit.read_tool && hit.id && !hit.read_args && (type !== 'pages' || hit.parent_url_id)) hit.read_args = { id: hit.id, ...(type === 'pages' ? { parent_url_id: hit.parent_url_id } : {}) };
		return { _type: type, ...hit };
	});
}

function slimSearchCollection(collection, type, perPage, retrievalVersion) {
	const hits = collection.hits || collection.grouped_hits.map((group) => group.hits?.[0]).filter(Boolean);
	const found = collection.found ?? 0;
	const page = collection.page ?? 1;
	return {
		found,
		out_of: collection.out_of ?? 0,
		page,
		has_more: collection.has_more ?? (perPage ? found > page * perPage : false),
		hits: hits.map((hit) => slimSearchHit(hit, type, retrievalVersion)),
	};
}

function slimSearchHit(hit, type, retrievalVersion) {
	if (!hit || typeof hit !== 'object') return hit;

	const document = hit.document || hit;
	const collection = type === 'memories' ? 'memory' : type;
	const metadata = {};
	const id = document.source_id || document.id || document._id;
	if (id !== undefined) metadata.id = id;
	if (collection === 'memory' && document.decision_key) {
		metadata.decision_key = document.decision_key;
		metadata.decision_version = document.decision_version;
	}
	if (document.metadata_truncated === true) metadata.metadata_truncated = true;
	for (const key of METADATA_FIELDS[collection] || ALL_METADATA_FIELDS) {
		if (document[key] !== undefined && document[key] !== '') metadata[key] = document[key];
	}
	if (collection === 'emails' && retrievalVersion >= 5) {
		metadata.created_at = document.created_at;
		metadata.updated_at = document.updated_at;
	}
	const result = compactMetadata(metadata);
	if (retrievalVersion >= 5 && (collection === 'notes' || collection === 'memory') && Object.hasOwn(document, 'source_passage')) result.source_passage = document.source_passage;
	const excerpt = buildExcerpt(hit, document);
	if (excerpt) result.excerpt = excerpt;
	const rangeRead = collection === 'pages' || collection === 'vault_files' || (collection === 'urls' && retrievalVersion >= 4);
	if (READ_TOOLS[collection] && (!rangeRead || retrievalVersion >= 1)) result.read_tool = READ_TOOLS[collection];
	const matchOffset = document.match_offset;
	const validOffset = Number.isSafeInteger(matchOffset) && matchOffset >= 0;
	const attachmentRead = collection === 'emails' && document.match_field === 'attachment_text_content';
	const bodyRangeRead = retrievalVersion >= 5 && V5_TEXT_READS.has(collection) && validOffset && !attachmentRead;
	if ((bodyRangeRead || (rangeRead && retrievalVersion >= 1)) && id !== undefined && (collection !== 'pages' || result.parent_url_id)) {
		if (validOffset) result.match_offset = matchOffset;
		result.read_args = { id, ...(collection === 'pages' ? { parent_url_id: result.parent_url_id } : {}), ...(validOffset ? { offset: matchOffset } : {}) };
	}
	if (retrievalVersion >= 2 && attachmentRead && id !== undefined) {
		result.match_field = document.match_field;
		if (validOffset) result.match_offset = matchOffset;
		result.read_args = { id, include_attachment_text: true, ...(retrievalVersion >= 4 ? { attachment_only: true } : {}), ...(validOffset ? { attachment_offset: matchOffset } : {}) };
	}
	const score = hit.text_match_info?.score ?? document.score;
	if (score !== undefined) result.score = score;
	return result;
}

function buildExcerpt(hit, document) {
	const highlights = CONTENT_FIELDS.flatMap((field) => [
		(Array.isArray(hit.highlights) ? hit.highlights.find((entry) => entry.field === field)?.snippet : undefined),
		hit.highlight?.[field]?.snippet || hit.highlight?.[field],
	]);
	for (const candidate of [...highlights, document.excerpt, ...CONTENT_FIELDS.map((field) => document[field])]) {
		if (typeof candidate !== 'string') continue;
		const text = cleanSearchText(candidate);
		if (text) return truncate(text);
	}
	return '';
}

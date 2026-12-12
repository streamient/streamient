const EXCERPT_MAX_CHARS = 400;

export const MCP_SEARCH_FIELDS = {
	notes: 'id,source_id,title,text_content,tags,project_id',
	memory: 'id,source_id,title,content,source,tags,project_id',
	urls: 'id,source_id,title,url,description,text_content,tags,project_id',
	emails: 'id,source_id,subject,from,to,cc,bcc,mailbox,labels,text_content,attachment_text_content,project_id',
	pages: 'id,source_id,title,url,parent_url_id,text_content,project_id',
	vault_files: 'id,source_id,title,path,kind,mime_type,size,text_content,project_id',
};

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
const ALL_METADATA_FIELDS = [...new Set(Object.values(METADATA_FIELDS).flat())];

export function slimSearchResults(results, { type, perPage } = {}) {
	if (Array.isArray(results)) return results.map((hit) => slimSearchHit(hit, type));
	if (!results || typeof results !== 'object') return results;
	if (Array.isArray(results.hits) || Array.isArray(results.grouped_hits)) return slimSearchCollection(results, type, perPage);

	return Object.fromEntries(Object.entries(results).map(([key, value]) => [key, slimSearchResults(value, { type: key, perPage })]));
}

function slimSearchCollection(collection, type, perPage) {
	const hits = collection.hits || collection.grouped_hits.map((group) => group.hits?.[0]).filter(Boolean);
	const found = collection.found ?? 0;
	const page = collection.page ?? 1;
	return {
		found,
		out_of: collection.out_of ?? 0,
		page,
		has_more: collection.has_more ?? (perPage ? found > page * perPage : false),
		hits: hits.map((hit) => slimSearchHit(hit, type)),
	};
}

function slimSearchHit(hit, type) {
	if (!hit || typeof hit !== 'object') return hit;

	const document = hit.document || hit;
	const collection = type === 'memories' ? 'memory' : type;
	const result = {};
	const id = document.source_id || document.id || document._id;
	if (id !== undefined) result.id = id;
	for (const key of METADATA_FIELDS[collection] || ALL_METADATA_FIELDS) {
		if (document[key] !== undefined && document[key] !== '') result[key] = document[key];
	}
	const excerpt = buildExcerpt(hit, document);
	if (excerpt) result.excerpt = excerpt;
	if (READ_TOOLS[collection]) result.read_tool = READ_TOOLS[collection];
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
		const text = candidate.replace(/<\/?(?:p|div|br|li|h[1-6]|blockquote|pre)\b[^>]*>/gi, ' ').replace(/__kk_hl_(?:start|end)__|<\/?[a-z][^>]*>/gi, '').replace(/\s+/g, ' ').trim();
		if (!text) continue;
		return text.length <= EXCERPT_MAX_CHARS ? text : `${text.slice(0, EXCERPT_MAX_CHARS - 3).trimEnd()}...`;
	}
	return '';
}

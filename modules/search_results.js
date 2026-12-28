import { createHmac, timingSafeEqual } from 'node:crypto';
import config from '../config.js';
import { isDecisionRef, searchDecisions } from './decision_search.js';
import { applyHealth } from './health_search.js';
import { SearchFilters } from './search_filters.js';
import { compactSearchHit, searchCollection } from './typesense.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { Project } from '../model/project.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import * as notes from '../services/note_service.js';
import * as memories from '../services/memory_service.js';
import * as urls from '../services/url_service.js';
import * as emails from '../services/email_ingest_service.js';

export class SearchResults {
	constructor(hostId, { includeEmails = true, excludeProjectId, models, search = searchCollection, decisionSearch = models ? null : searchDecisions, secret = config.sessionSecret } = {}) {
		this.hostId = hostId;
		this.includeEmails = includeEmails;
		this.excludeProjectId = excludeProjectId;
		this.models = models || { notes: Note, memory: Memory, urls: Url, emails: Email, vault_files: ObsidianFile };
		this.search = search;
		this.decisionSearch = decisionSearch;
		this.secret = secret;
	}

	static fields = { notes: 'title,text_content,tags,health_answer', memory: 'title,content,source,tags,health_answer', urls: 'title,url,description,text_content,tags', emails: 'subject,text_content,attachment_text_content', pages: 'title,url,text_content', vault_files: 'title,path,text_content' };
	static operations = { notes: { update: notes.updateNote, trash: notes.deleteNote }, memory: { update: memories.updateMemory, trash: memories.deleteMemory }, urls: { update: urls.updateUrl, trash: urls.deleteUrl }, emails: { update: emails.updateEmail, trash: emails.deleteEmail } };

	ticket(item, filters) {
		return createHmac('sha256', this.secret).update(JSON.stringify([String(this.hostId), item.type, item.id, item.version, SearchFilters.parse(filters)])).digest('hex');
	}

	row(type, doc, filters, selectionOnly = false) {
		const value = doc.toObject ? doc.toObject() : doc;
		const id = String(value.source_id || value._id || value.id);
		const version = value.updatedAt ? new Date(value.updatedAt).toISOString() : String(value.updated_at || value.crawled_at || '');
		const item = { id, type, version, ...(value.decision_key ? { decision_key: value.decision_key, decision_version: value.decision_version } : {}), actions: value.decision_key ? [] : type === 'emails' ? ['move', 'trash'] : ['notes', 'memory', 'urls'].includes(type) ? ['move', 'add_tags', 'remove_tags', 'trash'] : [] };
		item.ticket = this.ticket(item, filters);
		if (selectionOnly) return item;
		return { ...item, _type: type, title: value.title || value.subject || value.url || value.path || 'Untitled', project_id: String(value.project || value.project_id || ''), tags: value.tags || [], updated_at: value.updatedAt ? Math.floor(new Date(value.updatedAt).getTime() / 1000) : value.updated_at || value.crawled_at, excerpt: String(value.text_content || value.content || value.description || '').replace(/<[^>]*>/g, '').slice(0, 260), url: value.url || '', parent_url_id: value.parent_url_id || '' };
	}

	async collection(type, filters, page, perPage, selectionOnly = false, knownCount) {
		const Model = this.models[type];
		const start = (page - 1) * perPage;
		const decisions = type === 'memory' && !selectionOnly && this.decisionSearch ? await this.decisionSearch(this.hostId, { ...filters, excludeProjectId: this.excludeProjectId }, start, perPage) : { found: 0, hits: [] };
		const legacyStart = Math.max(0, start - decisions.found);
		const legacyLimit = perPage - decisions.hits.length;
		const active = decisions.hits.map(({ document }) => ({ document: this.row(type, document, filters) }));
		const mongo = SearchFilters.mongo(this.hostId, filters);
		if (this.excludeProjectId && !mongo.project) mongo.project = { $ne: this.excludeProjectId };
		if (!filters.query && Model) {
			if (type === 'notes' || type === 'memory') mongo['health.role'] = { $ne: 'merged' };
			const projection = selectionOnly ? '_id updatedAt' : '-embedding -content -text_content -attachment_text_content -html_content';
			const [found, docs] = await Promise.all([knownCount ?? Model.countDocuments(mongo), Model.find(mongo).select(projection).sort({ updatedAt: -1, _id: -1 }).skip(legacyStart).limit(legacyLimit || 1).lean()]);
			const matches = { found, hits: docs.slice(0, legacyLimit).map((document) => ({ document })) };
			const resolved = !selectionOnly && (Model === Note || Model === Memory) ? await applyHealth(this.hostId, type, matches) : matches;
			return { found: resolved.found + decisions.found, decisionCount: decisions.found, page, hits: active.concat(resolved.hits.map(({ document }) => ({ document: this.row(type, document, filters, selectionOnly) }))) };
		}
		const projection = selectionOnly ? { include_fields: Model ? 'id,source_id' : 'id,source_id,crawled_at', extra: { highlight_fields: 'none' } } : {};
		const filter_by = [SearchFilters.typesense(filters), this.excludeProjectId && 'project_id:!=' + SearchFilters.exact(this.excludeProjectId)].filter(Boolean).join(' && ');
		const indexed = await this.search(this.hostId, type, filters.query || '*', { queryBy: SearchResults.fields[type], filter_by, page, perPage: legacyLimit || 1, ...(decisions.found ? { offset: legacyStart } : {}), paginate: true, strict: true, ...projection });
		let hits = (indexed.hits || []).slice(0, legacyLimit);
		if (Model && hits.length) {
			const ids = hits.map((hit) => hit.document.source_id || hit.document.id).filter((id) => /^[a-f\d]{24}$/i.test(id));
			const docs = await Model.find({ ...mongo, _id: { $in: ids } }).select(selectionOnly ? '_id updatedAt' : '-embedding -html_content -attachment_text_content').lean();
			const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
			const pattern = type === 'emails' && !selectionOnly ? new RegExp(RegExp.escape(filters.query), 'iu') : null;
			hits = hits.flatMap((hit) => {
				const doc = byId.get(String(hit.document.source_id || hit.document.id));
				if (!doc) return [];
				const item = this.row(type, hit.document.health_role ? { ...doc, ...hit.document } : doc, filters, selectionOnly);
				if (pattern && hit.document.attachment_text_content) {
					const { match_field, match_offset, excerpt } = compactSearchHit(hit, (text) => text.search(pattern)).document;
					if (match_field === 'attachment_text_content') Object.assign(item, { match_field, match_offset, excerpt });
				}
				return [{ document: item }];
			});
		} else hits = hits.map((hit) => ({ document: this.row(type, hit.document, filters, selectionOnly) }));
		return { found: (indexed.found || 0) + decisions.found, decisionCount: decisions.found, page, hits: active.concat(hits) };
	}

	types(filters, allowedTypes = Object.keys(SearchResults.fields)) {
		return allowedTypes.filter((type) => (this.includeEmails || type !== 'emails') && SearchFilters.includesType(filters, type));
	}

	async list(input = {}, allowedTypes) {
		const filters = SearchFilters.parse(input);
		const page = Math.max(1, Math.floor(Number(input.page) || 1));
		const perPage = Math.min(100, Math.max(1, Math.floor(Number(input.per_page) || 10)));
		const types = this.types(filters, allowedTypes);
		const collections = await Promise.all(types.map(async (type) => [type, await this.collection(type, filters, page, perPage)]));
		const results = Object.fromEntries(collections.map(([type, { decisionCount, ...result }]) => [type, result]));
		const items = collections.flatMap(([, data]) => data.hits.map((hit) => hit.document));
		const total = collections.reduce((sum, [, data]) => sum + data.found, 0);
		const pages = Math.max(1, ...collections.map(([, data]) => Math.ceil(data.found / perPage)));
		const decisionCount = collections.reduce((sum, [, data]) => sum + (data.decisionCount || 0), 0);
		return { filters, results, items, total, ...(decisionCount ? { selectable_total: total - decisionCount } : {}), page, pages, per_page: perPage };
	}

	async selection(input) {
		const filters = SearchFilters.parse(input);
		const batchSize = 100;
		const collections = await Promise.all(this.types(filters).map(async (type) => {
			const items = new Map();
			let count;
			let page = 1;
			do {
				const result = await this.collection(type, filters, page, batchSize, true, count);
				count = result.found;
				for (const { document } of result.hits) items.set(document.id, document);
			} while (page++ * batchSize < count);
			return [...items.values()];
		}));
		return collections.flat();
	}

	// Re-read only the displayed cards, in batches, before asking for move confirmation.
	async movePreview(items, projectId) {
		const filters = SearchFilters.parse({ project_id: projectId });
		const mongo = SearchFilters.mongo(this.hostId, filters);
		const groups = Object.groupBy(items, (item) => item.type);
		const rows = await Promise.all(this.types(filters, Object.keys(SearchResults.operations)).map(async (type) => {
			const ids = groups[type]?.map((item) => item.id).filter((id) => /^[a-f\d]{24}$/i.test(id));
			if (!ids?.length) return [];
			const docs = await this.models[type].find({ ...mongo, _id: { $in: ids } }).select('title subject url project updatedAt tags').lean();
			return docs.filter((doc) => doc.project && doc.updatedAt && String(doc.project) !== this.excludeProjectId).map((doc) => this.row(type, doc, filters));
		}));
		return rows.flat();
	}

	async refresh(input) {
		const filters = SearchFilters.parse(input.filters);
		const { type, id } = input;
		const Model = this.models[type];
		if (type === 'memory' && isDecisionRef(id)) {
			const decision = SearchFilters.includesType(filters, type) && await this.decisionSearch?.(this.hostId, { ...filters, decisionIds: [id.slice('decision-'.length)] }, 0, 1);
			const hit = decision?.hits[0];
			return { id, type, success: true, removed: !hit, item: hit ? this.row(type, hit.document, filters) : null };
		}
		if (!Model || (type === 'emails' && !this.includeEmails) || !/^[a-f\d]{24}$/i.test(id || '')) throw Object.assign(new Error('Invalid record'), { status: 400 });
		if (!SearchFilters.includesType(filters, type)) return { id, type, success: true, removed: true, item: null };
		let doc = await Model.findOne({ ...SearchFilters.mongo(this.hostId, filters), _id: id }).lean();
		if (doc && filters.query && doc.is_indexed !== false) {
			const matches = await this.search(this.hostId, type, filters.query, { queryBy: SearchResults.fields[type], filter_by: [SearchFilters.typesense(filters), 'source_id:=' + SearchFilters.exact(id)].filter(Boolean).join(' && '), perPage: 1, paginate: true, strict: true });
			if (!matches.hits?.length) doc = null;
			else if (matches.hits[0].document.health_role) doc = { ...doc, ...matches.hits[0].document };
		} else if (doc && (Model === Note || Model === Memory)) {
			doc = (await applyHealth(this.hostId, type, { found: 1, hits: [{ document: doc }] })).hits[0]?.document;
		}
		if (doc && filters.query && doc.is_indexed === false) {
			// The existing update operations invalidate the index before reindexing.
			// Keep matching records visible during that window using their current text.
			const text = SearchResults.fields[type].split(',').map((field) => String(doc[field] || '')).join(' ').toLowerCase();
			if (!filters.query.toLowerCase().split(/\s+/).every((word) => text.includes(word))) doc = null;
		}
		return { id, type, success: true, removed: !doc, item: doc ? this.row(type, doc, filters) : null };
	}

	async apply(input, ctx = {}) {
		const filters = SearchFilters.parse(input.filters);
		if (!['move', 'add_tags', 'remove_tags', 'trash'].includes(input.action)) throw Object.assign(new Error('Invalid action'), { status: 400 });
		if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) throw Object.assign(new Error('Provide 1–50 selected records per request'), { status: 400 });
		if (input.items.some((item) => !item || ['id', 'type', 'version', 'ticket'].some((key) => typeof item[key] !== 'string'))) throw Object.assign(new Error('Every selection requires id, type, version and ticket'), { status: 400 });
		const tags = SearchFilters.parse({ tags: input.tags }).tags;
		if (['add_tags', 'remove_tags'].includes(input.action) && !tags.length) throw Object.assign(new Error('Select at least one tag'), { status: 400 });
		if (input.action === 'move' && (!/^[a-f\d]{24}$/i.test(input.project_id || '') || !(await Project.findOne({ _id: input.project_id, host_id: this.hostId }).select('_id').lean()))) throw Object.assign(new Error('Destination project is unavailable'), { status: 400 });
		const outcomes = [];
		const seen = new Set();
		for (const item of input.items) {
			const key = item.type + ':' + item.id;
			if (seen.has(key)) continue;
			seen.add(key);
			try {
				if (isDecisionRef(item.id)) throw new Error('Decisions are read-only in search.');
				const signature = this.ticket(item, filters);
				if (typeof item.ticket !== 'string' || item.ticket.length !== signature.length || !timingSafeEqual(Buffer.from(item.ticket), Buffer.from(signature))) throw new Error('Selection is invalid; search again.');
				const operation = SearchResults.operations[item.type];
				if (!operation || (item.type === 'emails' && (!this.includeEmails || input.action.endsWith('tags')))) throw new Error('This action is unavailable for this record type.');
				if (!SearchFilters.includesType(filters, item.type)) throw new Error('Record type is outside the selected filters.');
				const doc = await this.models[item.type].findOne({ ...SearchFilters.mongo(this.hostId, filters), _id: item.id }).lean();
				if (!doc || this.row(item.type, doc, filters).version !== item.version) throw new Error('Record changed since selection; review it before retrying.');
				const update = input.action === 'move' ? { project: input.project_id } : { tags: input.action === 'add_tags' ? [...new Set([...(doc.tags || []), ...tags])] : (doc.tags || []).filter((tag) => !tags.includes(tag)) };
				const context = { ...ctx, expected_updated_at: item.version };
				const result = input.action === 'trash' ? await operation.trash(this.hostId, item.id, context) : await operation.update(this.hostId, item.id, update, context);
				if (!result) throw new Error('Record is no longer available.');
				const row = this.row(item.type, result, filters);
				const removed = input.action === 'trash' || (filters.project_id && row.project_id !== filters.project_id) || filters.tags.some((tag) => !row.tags.includes(tag));
				outcomes.push({ id: item.id, type: item.type, success: true, removed: !!removed, item: row });
			} catch (error) {
				outcomes.push({ id: item.id, type: item.type, success: false, error: error.message });
			}
		}
		return outcomes;
	}
}

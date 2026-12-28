import { Decision } from '../model/decision.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { sanitizeText } from './text_sanitize.js';
import mongoose from '../model/mongoose.js';

export const isDecisionRef = (value) => typeof value === 'string' && /^decision-[a-f0-9]{24}$/.test(value);
export const isIndexedDecision = ({ id, source_id }) => isDecisionRef(source_id) || /^decision-[a-f0-9]{24}(?:_chunk_\d+)?$/.test(id);

// A decision may be the only result, even when the scoped evidence is a note.
async function decisionScopes(host_id, rows) {
	if (!rows.length) return new Map();
	const match = {
		host_id, in_trash: { $ne: true }, 'health.issue': { $exists: true }, 'health.role': 'scoped', 'health.peerType': 'decision',
		$expr: { $eq: ['$updatedAt', '$health.version'] },
		$or: rows.map(({ _id, project, version, updatedAt }) => ({ project, 'health.decision': _id, 'health.peer': _id, 'health.decisionVersion': version, 'health.peerVersion': updatedAt })),
	};
	const matches = await Promise.all([Memory, Note].map((model) => model.aggregate([
		{ $match: match },
		{ $group: { _id: '$health.decision', scopes: { $addToSet: '$health.decisionScope' } } },
	])));
	const labels = new Map();
	for (const { _id, scopes } of matches.flat()) {
		const id = String(_id);
		const values = labels.get(id) || new Set();
		for (const scope of scopes) if (scope) values.add(sanitizeText(scope));
		labels.set(id, values);
	}
	return labels;
}

// A question about a change can name a superseded value. Keep all words of the subject.
function topicPatterns(query) {
	if (/\b(?:no|not|never|without)\b|n['’]t\b/i.test(query)) return [];
	const topic = query.replace(/^(?:why|how|what|when|where|which)\s+(?:did|do|does|is|are|was|were|has|have|will)\s+(?:the\s+)?/i, '');
	const question = topic !== query;
	const subject = question ? topic.replace(/\?$/, '').split(/\s+(?:move[ds]?|change[ds]?|shift(?:s|ed)?)(?=\s+(?:and|to|from|on|by)\b|$)/i, 1)[0] : topic;
	const terms = subject.split(/\s+/).slice(0, 16);
	if (!question && (terms.length < 2 || !terms.some(term => /^date$/i.test(term)))) return [];
	if (!/[\p{L}\p{N}]{3}/u.test(subject) || /^(?:this|that|they|you)$/i.test(subject)) return [];
	return terms.map(term => /^date$/i.test(term) ? '\\b(?:date|day)\\b' : RegExp.escape(term));
}

export async function searchDecisions(host_id, { query, project_id, tags = [], excludeProjectId, decisionIds } = {}, offset, limit) {
	if ([project_id, excludeProjectId].some((id) => id && !mongoose.isObjectIdOrHexString(id))) return { found: 0, hits: [] };
	const project = project_id ? new mongoose.Types.ObjectId(project_id) : excludeProjectId ? { $ne: new mongoose.Types.ObjectId(excludeProjectId) } : undefined;
	const match = { host_id, current: { $ne: null }, ...(project ? { project } : {}), ...(tags.length ? { 'current.tags': { $all: tags } } : {}), ...(decisionIds ? { _id: { $in: decisionIds.map((id) => new mongoose.Types.ObjectId(id)) } } : {}) };
	const text = query && query !== '*' ? query.slice(0, 512).trim() : '';
	const lookup = patterns => {
		const $and = patterns.map($regex => {
			const pattern = { $regex, $options: 'i' };
			return { $or: [{ key: pattern }, { 'current.title': pattern }, { 'current.content': pattern }, { 'current.tags': pattern }] };
		});
		return Decision.aggregate([
			{ $match: $and.length ? { ...match, $and } : match },
			{ $project: { project: 1, key: 1, current: 1, version: 1, updatedAt: 1 } },
			{ $sort: { updatedAt: -1, _id: -1 } },
			{ $facet: { count: [{ $count: 'total' }], rows: limit ? [{ $skip: offset }, { $limit: limit }] : [{ $match: { _id: null } }] } },
		]);
	};
	const terms = text ? text.split(/\s+/).slice(0, 16) : [];
	// A substring such as "update" would suppress the date/day fallback.
	let [result] = await lookup(terms.map(term => project_id && terms.length > 1 && /^date$/i.test(term) ? '\\bdate\\b' : RegExp.escape(term)));
	if (project_id && text && !result?.count[0]?.total) {
		const patterns = topicPatterns(text);
		if (patterns.length) [result] = await lookup(patterns);
	}
	const found = result?.count[0]?.total ?? 0;
	const rows = result?.rows || [];
	const scopes = await decisionScopes(host_id, rows);
	const hits = rows.map((row) => {
		const id = 'decision-' + row._id;
		const { content, tags } = row.current;
		const scope = Array.from(scopes.get(String(row._id)) || []).sort().join(', ');
		const title = scope ? '[Scope · ' + scope + '] ' + row.current.title : row.current.title;
		return { document: { id, source_id: id, project_id: String(row.project), title, content, tags, updated_at: Math.floor(row.updatedAt.getTime() / 1000), decision_key: row.key, decision_version: row.version, decision_status: 'active' } };
	});
	return { found, hits };
}

export function mergeDecisionHits(decisions, legacy, limit) {
	if (!decisions.found) return legacy;
	const { grouped_hits, ...result } = legacy;
	return { ...result, found: (legacy.found || 0) + decisions.found, hits: [...decisions.hits, ...(legacy.hits || [])].slice(0, limit) };
}

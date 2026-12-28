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

export async function searchDecisions(host_id, { query, project_id, tags = [], excludeProjectId, decisionIds } = {}, offset, limit) {
	if ([project_id, excludeProjectId].some((id) => id && !mongoose.isObjectIdOrHexString(id))) return { found: 0, hits: [] };
	const project = project_id ? new mongoose.Types.ObjectId(project_id) : excludeProjectId ? { $ne: new mongoose.Types.ObjectId(excludeProjectId) } : undefined;
	const match = { host_id, current: { $ne: null }, ...(project ? { project } : {}), ...(tags.length ? { 'current.tags': { $all: tags } } : {}), ...(decisionIds ? { _id: { $in: decisionIds.map((id) => new mongoose.Types.ObjectId(id)) } } : {}) };
	if (query && query !== '*') {
		// Match literal terms in the current choice only. Cap user input before building predicates.
		const terms = query.slice(0, 512).trim().split(/\s+/).filter(Boolean).slice(0, 16);
		match.$and = terms.map((term) => {
			const pattern = { $regex: RegExp.escape(term), $options: 'i' };
			return { $or: [{ key: pattern }, { 'current.title': pattern }, { 'current.content': pattern }, { 'current.tags': pattern }] };
		});
		if (!terms.length) delete match.$and;
	}
	const [result] = await Decision.aggregate([
		{ $match: match },
		{ $project: { project: 1, key: 1, current: 1, version: 1, updatedAt: 1 } },
		{ $sort: { updatedAt: -1, _id: -1 } },
		{ $facet: { count: [{ $count: 'total' }], rows: limit ? [{ $skip: offset }, { $limit: limit }] : [{ $match: { _id: null } }] } },
	]);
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

import mongoose from '../model/mongoose.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { Decision } from '../model/decision.js';
import { SearchFilters } from './search_filters.js';
import { sanitizeText } from './text_sanitize.js';

const models = { notes: Note, memory: Memory, decision: Decision };
const labels = { primary: 'Merged answer', proposal: 'Proposal', historical: 'Historical', current: 'Current', scoped: 'Scope' };
const idOf = (doc) => String(doc.source_id || doc._id || doc.id);

// Typesense conversation mode generates its answer before the app can verify sources.
export async function hasHealth(host_id, filters) {
	const types = ['notes', 'memory'].filter((type) => SearchFilters.includesType(filters, type));
	const match = { ...SearchFilters.mongo(host_id, filters), 'health.issue': { $exists: true } };
	if (match.project) match.project = new mongoose.Types.ObjectId(match.project);
	const results = await Promise.all(types.map((type) => models[type].aggregate([{ $match: match }, { $limit: 1 }, { $project: { _id: 1 } }])));
	return results.some((rows) => rows.length);
}

// Read only the returned page. A move, edit or trash on either side invalidates
// the resolution even before the background scan has cleared the pair.
export async function applyHealth(host_id, type, result) {
	if (!['notes', 'memory'].includes(type)) return result;
	const ids = result.hits?.map(({ document }) => idOf(document)).filter((id) => /^[a-f\d]{24}$/i.test(id));
	if (!ids?.length) return result;
	const rows = await models[type].aggregate([
		{ $match: { host_id, _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) }, in_trash: { $ne: true }, 'health.issue': { $exists: true }, $expr: { $eq: ['$updatedAt', '$health.version'] } } },
		{ $project: { project: 1, health: 1 } },
	]);
	if (!rows.length) return result;
	const active = new Map();
	await Promise.all(Object.entries(Object.groupBy(rows, (row) => row.health.peerType)).map(async ([peerType, group]) => {
		const decision = peerType === 'decision';
		const peers = await models[peerType].find({ host_id, _id: { $in: group.map(({ health }) => health.peer) }, ...(decision ? { current: { $ne: null } } : { in_trash: { $ne: true } }) }).select('project updatedAt version health.issue').lean();
		const byId = new Map(peers.map((peer) => [String(peer._id), peer]));
		for (const { _id, health, project } of group) {
			const peer = byId.get(String(health.peer));
			if (!peer || String(peer.project) !== String(project) || +peer.updatedAt !== +health.peerVersion) continue;
			if (decision ? peer.version !== health.decisionVersion : String(peer.health?.issue) !== String(health.issue)) continue;
			active.set(String(_id), { health, project: String(project) });
		}
	}));
	const { grouped_hits, ...safe } = result;
	safe.hits = result.hits.flatMap((hit) => {
		const doc = hit.document;
		const row = active.get(idOf(doc));
		if (!row) return [hit];
		const { health, project } = row;
		if (health.role === 'merged') return [];
		if (!doc.project_id && !doc.project) return [hit];
		if (project !== String(doc.project_id || doc.project)) return [];
		const label = labels[health.role] + (health.scope ? ' · ' + sanitizeText(health.scope) : '');
		const document = { ...doc, health_role: health.role };
		if (doc.title !== undefined) document.title = '[' + label + '] ' + doc.title;
		if (health.decision) document.health_decision_id = String(health.decision);
		if (health.role !== 'primary') return [{ ...hit, document }];
		// The merged body has no offsets or highlights in either original.
		delete document.chunk_index;
		delete document.total_chars;
		const field = type === 'memory' ? 'content' : 'text_content';
		if (doc[field] !== undefined || doc._id) document[field] = sanitizeText(health.content || '');
		return [{ document, text_match_info: hit.text_match_info, vector_distance: hit.vector_distance }];
	});
	safe.found = Math.max(0, result.found - (result.hits.length - safe.hits.length));
	return safe;
}

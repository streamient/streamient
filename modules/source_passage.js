import { textWindowProjection } from '../model/mongoose.js';
import { SearchFilters } from './search_filters.js';
import { sanitizeText } from './text_sanitize.js';

const limit = 480;
const objectId = /^[a-f0-9]{24}$/;

export async function readSourcePassage(Model, field, hostId, filters, indexed, hint, matchIndex) {
	const { source_id, project_id, claim, updated_at, total_chars } = indexed;
	if (typeof source_id !== 'string' || !objectId.test(source_id) || typeof project_id !== 'string' || !objectId.test(project_id) ||
		(filters.project_id && project_id !== filters.project_id) ||
		typeof claim !== 'string' || !claim || !Number.isSafeInteger(updated_at)) return null;

	const offset = Math.max(0, Math.min((hint ?? 0) - 180, (total_chars ?? 0) - limit));
	// A publication claim becomes readable only after the indexer marks that record version indexed.
	const record = await Model.findOne({ ...SearchFilters.mongo(hostId, { ...filters, project_id }), _id: source_id, index_claim: claim, is_indexed: true })
		.select({ updatedAt: 1, ...textWindowProjection('$' + field, { offset, limit }) }).setOptions({ timeoutMS: 200 }).lean();
	const revision = record?.updatedAt;
	const text = record?.text_content;
	if (!(revision instanceof Date) || Math.floor(revision.getTime() / 1000) !== updated_at ||
		typeof text !== 'string' || !text.trim() || sanitizeText(text) !== text) return null;

	const characters = Array.from(text);
	const end_offset = offset + characters.length;
	if (!Number.isSafeInteger(record.total_chars) || end_offset !== Math.min(offset + limit, record.total_chars)) return null;
	const position = hint === undefined ? 'missing' :
		matchIndex?.(characters.slice(hint - offset).join('')) === 0 ? 'literal' : 'approximate';
	return { field, revision: revision.toISOString(), text, offset, end_offset, total_chars: record.total_chars, clipped_left: offset > 0, clipped_right: end_offset < record.total_chars, position };
}

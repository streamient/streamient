import { Decision } from '../model/decision.js';
import mongoose from '../model/mongoose.js';
import { invalidateMcpCursors } from '../modules/typesense.js';
import { sanitizeText } from '../modules/text_sanitize.js';
import { acquireProjectWrite, requireActiveProject } from './project_service.js';
import { scanChanged } from './memory_health_scan.js';

const keyPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const refPattern = /^decision-([a-f0-9]{24})$/;

function invalid(message) {
	return Object.assign(new Error(message), { status: 400, code: 'invalid_decision' });
}

function validateKey(key) {
	if (typeof key !== 'string' || !keyPattern.test(key)) throw invalid('Use a lowercase decision key of up to 128 letters, digits, dots, underscores or hyphens.');
}

function versionBody(data, userId, version, at) {
	const { title, content, tags = [] } = data;
	if (typeof title !== 'string' || title.length > 300 || !sanitizeText(title).trim() ||
		typeof content !== 'string' || content.length > 16000 || !sanitizeText(content).trim() ||
		!Array.isArray(tags) || tags.length > 30 || tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 200)) {
		throw invalid('Provide a title (up to 300 characters), content (up to 16000), and up to 30 tags of up to 200 characters.');
	}
	return { title: sanitizeText(title).trim(), content: sanitizeText(content), tags: [...new Set(tags.map((tag) => sanitizeText(tag).trim()).filter(Boolean))], version, actor: new mongoose.Types.ObjectId(userId), at };
}

function response(row) {
	return { id: 'decision-' + row._id, key: row.key, project_id: String(row.project), version: row.version, state: row.current ? 'active' : 'revoked', current: row.current };
}

export async function changeDecision(host_id, userId, projectId, key, data, { revoke = false, session: reviewSession } = {}) {
	validateKey(key);
	const expected = data?.expected_version;
	if (!Number.isSafeInteger(expected) || expected < (revoke ? 1 : 0) || expected >= Number.MAX_SAFE_INTEGER) throw invalid('Provide the expected decision version. Use 0 to create a new key.');
	const now = new Date();
	const current = revoke ? null : versionBody(data, userId, expected + 1, now);
	// A health review already owns the project gate and must commit its audit entry in the same transaction.
	const write = reviewSession ? null : await acquireProjectWrite(host_id, projectId);
	try {
		// Creation relies on the unique key index. Wait for it before accepting writes.
		await Decision.init();
		const scope = { host_id, project: write?.projectId ?? projectId, key };
		const persist = async (session) => {
			const archived = { $mergeObjects: ['$current', { state: revoke ? 'revoked' : 'superseded', ended_by: new mongoose.Types.ObjectId(userId), ended_at: now }] };
			const persisted = expected === 0 ? (await Decision.create([{ ...scope, current, version: 1 }], { session }))[0] : await Decision.findOneAndUpdate({ ...scope, version: expected, ...(revoke ? { current: { $ne: null } } : {}) }, [
				{ $set: {
					history: { $cond: [{ $ne: ['$current', null] }, { $concatArrays: ['$history', [archived]] }, '$history'] },
					current: { $literal: current }, version: expected + 1, updatedAt: now,
				} },
			], { session, updatePipeline: true, timestamps: false, returnDocument: 'after' }).lean();
			if (persisted && !(await invalidateMcpCursors(host_id, session)).matchedCount) throw Object.assign(new Error('Account access is unavailable'), { status: 403, code: 'account_unavailable' });
			return persisted;
		};
		const decision = reviewSession ? await persist(reviewSession) : await write.publish(persist);
		if (decision) {
			if (reviewSession) return decision;
			void scanChanged(host_id, 'decision', [decision.toObject?.() ?? decision]);
			return response(decision);
		}
	} catch (err) {
		if (err.code === 10334 || err.code === 17419) throw Object.assign(new Error('This decision has reached MongoDB’s document size limit.'), { status: 409, code: 'decision_history_full' });
		if (err.code !== 11000 || expected !== 0) throw err;
	} finally {
		await write?.release();
	}
	throw Object.assign(new Error('Decision changed or the requested transition is unavailable. Read the current version before retrying.'), { status: 409, code: 'decision_conflict' });
}

export async function readDecision(host_id, projectId, key) {
	validateKey(key);
	const project = await requireActiveProject(host_id, projectId);
	const row = await Decision.findOne({ host_id, project, key }).lean();
	return row ? response(row) : null;
}

export async function readDecisionHistory(host_id, projectId, key, { offset = 0, limit = 20 } = {}) {
	validateKey(key);
	if (!Number.isInteger(offset) || offset < 0 || offset > 2147483647 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('Use a nonnegative history offset and a limit from 1 to 100.');
	const project = await requireActiveProject(host_id, projectId);
	const [row] = await Decision.aggregate([
		{ $match: { host_id, project, key } },
		{ $project: { key: 1, project: 1, version: 1, current: 1, total: { $size: '$history' }, history: { $slice: [{ $reverseArray: '$history' }, offset, limit] } } },
	]);
	if (!row) return null;
	return { ...response(row), history: row.history, next_offset: offset + row.history.length < row.total ? offset + row.history.length : null };
}

export async function readDecisionMemory(host_id, id) {
	const row = await Decision.findOne({ host_id, _id: refPattern.exec(id)[1], current: { $ne: null } }).lean();
	if (!row) return null;
	return { _id: id, id, project: row.project, title: row.current.title, content: row.current.content, tags: row.current.tags, updatedAt: row.updatedAt, decision_key: row.key, decision_version: row.version };
}

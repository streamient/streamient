import { isDeepStrictEqual } from 'node:util';
import { TaskCheckpoint } from '../model/task_checkpoint.js';
import { CHECKPOINT_KEY, CHECKPOINT_PROJECT, CHECKPOINT_STAGES, CHECKPOINT_BYTE_LIMIT, CHECKPOINT_TEXT_FIELDS } from '../modules/task_checkpoint.js';
import { sanitizeText } from '../modules/text_sanitize.js';
import { acquireProjectWrite, getProject } from './project_service.js';

function invalid(message) {
	return Object.assign(new Error(message), { status: 400, code: 'invalid_checkpoint' });
}

function validateScope(projectId, taskKey) {
	if (typeof projectId !== 'string' || !CHECKPOINT_PROJECT.test(projectId)) throw invalid('Specify an explicit project ID.');
	if (taskKey !== undefined && (typeof taskKey !== 'string' || !CHECKPOINT_KEY.test(taskKey))) throw invalid('Use a stable lowercase task key.');
}

function checkpointSnapshot(data) {
	const { expected_version, stage, references, decision_keys, ...fields } = data;
	if (!CHECKPOINT_STAGES.includes(stage) || Object.keys(fields).length !== CHECKPOINT_TEXT_FIELDS.length ||
		CHECKPOINT_TEXT_FIELDS.some(field => typeof fields[field] !== 'string' || fields[field].length > CHECKPOINT_BYTE_LIMIT || fields[field] !== sanitizeText(fields[field])) ||
		!fields.title.trim() || !fields.next_step.trim() || fields.title.length > 200 ||
		!Array.isArray(references) || references.length > 8 || references.some(value => typeof value !== 'string' || !value.trim() || value.length > 320 || value !== sanitizeText(value)) ||
		!Array.isArray(decision_keys) || decision_keys.length > 8 || decision_keys.some(key => typeof key !== 'string' || !CHECKPOINT_KEY.test(key))) {
		throw invalid('Supply the compact checkpoint fields and up to eight references and decision keys.');
	}
	const snapshot = { ...fields, stage, references: [...new Set(references)], decision_keys: [...new Set(decision_keys)] };
	if (Buffer.byteLength(JSON.stringify(snapshot)) > CHECKPOINT_BYTE_LIMIT) throw invalid('Checkpoint exceeds the 4096-byte limit.');
	return snapshot;
}

function metadata(row) {
	return { id: String(row._id), project_id: String(row.project), task_key: row.task_key, version: row.version, title: row.snapshot.title, stage: row.snapshot.stage, saved_at: row.updatedAt };
}

export async function findTaskCheckpoint(host_id, projectId, { task_key, query } = {}) {
	validateScope(projectId, task_key);
	if ((task_key === undefined) === (query === undefined) || (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 128 || query !== sanitizeText(query)))) throw invalid('Supply one task key or a short task phrase.');
	const project = await getProject(host_id, projectId, { mcp: true });
	if (!project) throw Object.assign(new Error('Active project not found'), { status: 404, code: 'project_not_found' });
	const scope = { host_id, project: project._id };
	if (task_key !== undefined) {
		const row = await TaskCheckpoint.findOne({ ...scope, task_key }).maxTimeMS(1000).lean();
		return { checkpoint: row ? { ...metadata(row), snapshot: row.snapshot } : null };
	}

	const phrase = query.trim().replace(/\s+/g, ' ');
	const title = new RegExp(RegExp.escape(phrase), 'i');
	const key = new RegExp(RegExp.escape(phrase.toLowerCase().replaceAll(' ', '-')));
	const rows = await TaskCheckpoint.find({ ...scope, $or: [{ task_key: key }, { 'snapshot.title': title }] })
		.select('project task_key version snapshot.title snapshot.stage updatedAt')
		.sort({ task_key: 1 }).limit(6).maxTimeMS(1000).lean();
	return { candidates: rows.slice(0, 5).map(metadata), has_more: rows.length > 5 };
}

export async function setTaskCheckpoint(host_id, projectId, taskKey, data) {
	validateScope(projectId, taskKey);
	if (taskKey === undefined) throw invalid('Supply a stable task key.');
	const expected = data?.expected_version;
	if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER) throw invalid('Supply the version you read. Use 0 to create a new task.');
	const snapshot = checkpointSnapshot(data);
	const write = await acquireProjectWrite(host_id, projectId);
	try {
		await TaskCheckpoint.init();
		const scope = { host_id, project: write.projectId, task_key: taskKey };
		return await write.publish(async session => {
			const current = await TaskCheckpoint.findOne(scope).session(session).read('primary').maxTimeMS(1000).lean();
			// Only the current revision can acknowledge a retry. An intervening edit must surface as a conflict.
			if (current && (current.version === expected || current.version === expected + 1) && isDeepStrictEqual(current.snapshot, snapshot)) {
				return { ...metadata(current), deduplicated: true };
			}
			if ((current?.version ?? 0) !== expected) throw conflict();
			const row = current
				? await TaskCheckpoint.findOneAndUpdate({ ...scope, version: expected }, { $set: { snapshot, version: expected + 1 } }, { session, returnDocument: 'after' }).lean()
				: (await TaskCheckpoint.create([{ ...scope, snapshot, version: 1 }], { session }))[0];
			if (!row) throw conflict();
			return { ...metadata(row), deduplicated: false };
		});
	} catch (err) {
		if (err.code === 11000) throw conflict();
		throw err;
	} finally {
		await write.release();
	}
}

function conflict() {
	return Object.assign(new Error('Checkpoint changed. Read the current task checkpoint before retrying.'), { status: 409, code: 'checkpoint_conflict' });
}

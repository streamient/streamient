import { Decision } from '../model/decision.js';
import { TaskCheckpoint } from '../model/task_checkpoint.js';
import { MemoryIssue } from '../model/memory_issue.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { User } from '../model/user.js';
import { Project } from '../model/project.js';
import { TEAM_MEMBER_ROLES } from '../model/tenant_member.js';
import { Tenant } from '../modules/tenancy.js';
import { CHECKPOINT_PROJECT } from '../modules/task_checkpoint.js';
import { isPaidPlan } from './subscription_access_service.js';
import { availableProject } from './project_service.js';

const pageSize = 10;
const reference = /^(notes?|memory):([a-f0-9]{24})$/;
const error = (status, code, message) => Object.assign(new Error(message), { status, code });

export function canReadActivity(req) {
	return req.host_id && req.userId && TEAM_MEMBER_ROLES.includes(req.memberRole) && !req.mcpAppRestricted && !req.tokenScope && !req.streamientDemoFixtures && !req.session?.impersonating && !req.session?.signupExpiresAt;
}

function before(cursor, project) {
	if (cursor === undefined) return [];
	const match = typeof cursor === 'string' && /^([a-f0-9]{24})\.(\d{1,13})\.((?:decision|checkpoint)-[a-f0-9]{24})\.(\d{1,16})$/.exec(cursor);
	if (!match || match[1] !== project || !Number.isSafeInteger(+match[4])) throw error(400, 'invalid_activity_cursor', 'Use an activity cursor from this project.');
	const at = new Date(+match[2]);
	const source = match[3];
	return [{ $match: { $or: [{ at: { $lt: at } }, { at, source: { $lt: source } }, { at, source, version: { $lt: +match[4] } }] } }];
}

function timeline(scope, cursor) {
	// Pair each version with its predecessor. A revocation consumes a version but only writes the ending metadata.
	return Decision.aggregate([
		{ $match: scope },
		{ $project: { key: 1, pair: { $zip: { inputs: [
			{ $concatArrays: ['$history', { $cond: ['$current', ['$current'], []] }] },
			{ $concatArrays: [[null], '$history'] },
		] } } } },
		{ $unwind: '$pair' },
		{ $project: { key: 1, item: { $first: '$pair' }, prior: { $last: '$pair' } } },
		{ $set: { revoke: { $cond: [{ $eq: ['$item.state', 'revoked'] }, [false, true], [false]] } } },
		{ $unwind: '$revoke' },
		{ $project: {
			key: 1, source: { $concat: ['decision-', { $toString: '$_id' }] },
			at: { $cond: ['$revoke', '$item.ended_at', '$item.at'] },
			version: { $cond: ['$revoke', { $add: ['$item.version', 1] }, '$item.version'] },
			current: { $cond: ['$revoke', null, '$item'] },
			previous: { $cond: ['$revoke', '$item', { $cond: [{ $eq: ['$prior.state', 'superseded'] }, '$prior', null] }] },
		} },
		{ $unionWith: { coll: TaskCheckpoint.collection.name, pipeline: [
			{ $match: scope },
			{ $project: { task_key: 1, version: 1, snapshot: 1, at: '$updatedAt', source: { $concat: ['checkpoint-', { $toString: '$_id' }] } } },
		] } },
		...cursor,
		{ $sort: { at: -1, source: -1, version: -1 } },
		{ $limit: pageSize + 1 },
	]).option({ maxTimeMS: 5000 });
}

async function relatedTasks(scope, keys) {
	if (!keys.length) return new Map();
	const rows = await TaskCheckpoint.aggregate([
		{ $match: { ...scope, 'snapshot.decision_keys': { $in: keys } } },
		{ $sort: { updatedAt: -1, _id: -1 } },
		{ $unwind: '$snapshot.decision_keys' },
		{ $match: { 'snapshot.decision_keys': { $in: keys } } },
		{ $facet: {
			open: [
				{ $match: { 'snapshot.stage': { $ne: 'completion' } } },
				{ $group: { _id: '$snapshot.decision_keys', task: { $first: { task_key: '$task_key', title: '$snapshot.title', stage: '$snapshot.stage', next_step: '$snapshot.next_step', blockers: '$snapshot.blockers' } } } },
			],
			linked: [
				{ $match: { 'snapshot.references': reference } },
				{ $group: { _id: '$snapshot.decision_keys', refs: { $first: '$snapshot.references' } } },
			],
		} },
	]).option({ maxTimeMS: 3000 });
	const { open, linked } = rows[0];
	return new Map(keys.map(key => [key, { task: open.find(r => r._id === key)?.task, refs: linked.find(r => r._id === key)?.refs || [] }]));
}

async function reviewEvidence(scope, decisions) {
	const changes = decisions.filter(row => row.current && row.previous);
	if (!changes.length) return new Map();
	const reviews = await MemoryIssue.aggregate([
		{ $match: { ...scope, 'records.id': { $in: changes.map(row => row._id) }, 'records.0.type': 'decision' } },
		{ $unwind: '$history' },
		{ $match: { 'history.action': 'replace', 'history.decisionVersion': { $in: changes.map(row => row.version) } } },
		{ $project: { decision: { $first: '$records.id' }, version: '$history.decisionVersion', record: { $last: '$records' }, stamp: { $last: '$history.versions' } } },
	]).option({ maxTimeMS: 3000 });
	return new Map(reviews.map(r => [String(r.decision) + '.' + r.version, { type: r.record.type, id: r.record.id, stamp: r.stamp, via: 'review' }]));
}

async function context(scope, decisions) {
	const keys = decisions.filter(d => d.current && !d.current.state).map(d => d.key);
	const [tasks, reviews] = await Promise.all([relatedTasks(scope, keys), reviewEvidence(scope, decisions)]);
	const refs = decisions.map(row => {
		const review = reviews.get(String(row._id) + '.' + row.version);
		if (review) return [review];
		// A checkpoint names a key, not a version. Never attach its references to a historical choice.
		if (!row.current || row.current.state) return [];
		return tasks.get(row.key).refs.filter(value => reference.test(value)).map(value => {
			const [type, id] = value.split(':');
			return { type: type === 'memory' ? 'memory' : 'notes', id, via: 'checkpoint' };
		});
	});
	const records = new Map();
	await Promise.all([['notes', Note, '$text_content'], ['memory', Memory, '$content']].map(async ([type, model, field]) => {
		const ids = refs.flat().filter(ref => ref.type === type).map(ref => ref.id);
		if (!ids.length) return;
		const docs = await model.find({ ...scope, _id: { $in: ids }, in_trash: { $ne: true } }).select({ owner: 1, updatedAt: 1, title: { $substrCP: ['$title', 0, 300] }, excerpt: { $substrCP: [field, 0, 600] } }).lean();
		for (const doc of docs) records.set(type + ':' + doc._id, doc);
	}));
	const authors = [...decisions.flatMap(d => [d.current?.actor, d.current?.ended_by, d.previous?.ended_by]), ...Array.from(records.values(), doc => doc.owner)].filter(Boolean);
	const users = await User.find({ _id: { $in: authors } }).select('name').lean();
	const names = new Map(users.map(u => [String(u._id), u.name]));
	const name = id => names.get(String(id)) || 'Former member';
	const details = new Map();
	for (const [index, row] of decisions.entries()) {
		const ref = refs[index].find(r => records.has(r.type + ':' + r.id));
		const doc = ref && records.get(ref.type + ':' + ref.id);
		const source = doc && (ref.via === 'checkpoint' || doc.updatedAt.toISOString() === ref.stamp)
			? { type: ref.type, id: String(doc._id), title: doc.title, excerpt: doc.excerpt, at: doc.updatedAt.toISOString(), author: name(doc.owner), via: ref.via } : null;
		const { current, previous, key, version } = row;
		details.set(row, {
			type: 'decision', key,
			action: !current ? 'revoked' : previous ? 'changed' : version === 1 ? 'created' : 'restored',
			actor: name(current ? current.actor : previous.ended_by),
			state: current ? current.state || 'active' : 'revoked',
			...(current?.ended_at && { ended_at: current.ended_at.toISOString(), ended_by: name(current.ended_by) }),
			...(current?.state === 'superseded' && { superseded_by: version + 1 }),
			current: choice(current), previous: choice(previous), supporting_record: source,
			next_task: current && !current.state ? tasks.get(key)?.task || null : null,
		});
	}
	return details;
}

function choice(item) {
	if (!item) return null;
	const { title, content, tags, version } = item;
	return { title, content, tags, version };
}

export async function listProjectActivity(req, projectId = req.query.project_id) {
	if (!canReadActivity(req)) throw error(403, 'activity_forbidden', 'Project activity requires workspace access and a full profile.');
	const { host_id } = req;
	const tenant = await Tenant.findOne({ host_id, is_active: true, 'deletion.requested_at': null }).select('plan').lean();
	if (!isPaidPlan(tenant?.plan)) throw error(403, 'pro_required', 'Activity requires Pro or Team.');
	if (typeof projectId !== 'string' || !CHECKPOINT_PROJECT.test(projectId)) throw error(400, 'invalid_project', 'Specify a project ID.');
	const cursor = before(req.query.cursor, projectId);
	const project = await Project.findOne({ host_id, _id: projectId, is_active: true, ...availableProject() }).select('_id').lean();
	if (!project) throw error(404, 'project_not_found', 'Active project not found.');
	const scope = { host_id, project: project._id };
	const rows = await timeline(scope, cursor);
	const decisions = rows.slice(0, pageSize).filter(row => row.key);
	const details = decisions.length && await context(scope, decisions);
	const events = [];
	let bytes = 0;
	for (const row of rows.slice(0, pageSize)) {
		const { source, version, at, snapshot, task_key } = row;
		const event = { id: source + '.' + version, version, at: at.toISOString() };
		if (snapshot) {
			const { title, stage, verified_work, delta, blockers, next_step, references, decision_keys } = snapshot;
			Object.assign(event, { type: 'checkpoint', task_key, title, stage, verified_work, delta, blockers, next_step, references, decision_keys });
		} else Object.assign(event, details.get(row));
		// Keep agent pages small, but always return a whole change and advance the cursor.
		bytes += Buffer.byteLength(JSON.stringify(event));
		if (events.length && bytes > 32000) break;
		events.push(event);
	}
	const last = events.at(-1);
	return { project_id: projectId, events, next_cursor: events.length < rows.length ? projectId + '.' + Date.parse(last.at) + '.' + last.id : null };
}

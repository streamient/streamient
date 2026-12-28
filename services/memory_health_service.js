import { createHash } from 'node:crypto';
import mongoose from '../model/mongoose.js';
import { MemoryIssue } from '../model/memory_issue.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { Decision } from '../model/decision.js';
import { TenantMember } from '../model/tenant_member.js';
import { User } from '../model/user.js';
import { Tenant, withTenantWork } from '../modules/tenancy.js';
import { emitToTenant } from '../modules/socket.js';
import { sanitizeText } from '../modules/text_sanitize.js';
import { invalidateMcpCursors, indexDocument } from '../modules/typesense.js';
import { createLogger } from '../modules/logger.js';
import { canManageTeam } from './team_service.js';
import { isPaidPlan } from './subscription_access_service.js';
import { acquireProjectWrite, availableProject } from './project_service.js';
import { changeDecision } from './decision_service.js';
import { scanChanged, scanProject } from './memory_health_scan.js';

const models = { memory: Memory, notes: Note, decision: Decision };
const log = createLogger('memory-health');
const pageSize = 20;
const error = (status, message, code = 'invalid_health_request') => Object.assign(new Error(message), { status, code });
const missing = () => error(404, 'This issue is no longer available.', 'health_unavailable');
const changed = () => error(409, 'The evidence has changed. Review it again.', 'health_changed');
const objectId = (id) => {
	if (typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id)) throw error(400, 'A valid ID is required.');
	return new mongoose.Types.ObjectId(id);
};
const active = (type) => type === 'decision' ? { current: { $ne: null } } : { in_trash: { $ne: true } };
const version = (record) => record.version ? String(record.version) : record.stamp.toISOString();
const bodyOf = (doc) => doc.current?.content ?? doc.text_content ?? doc.content ?? '';

export async function healthEnabled(host_id) {
	const tenant = await Tenant.findOne({ host_id, is_active: true, 'deletion.requested_at': null }).select('plan').lean();
	return isPaidPlan(tenant?.plan);
}

function member(req) {
	return req.authMethod === 'session' && req.userId && req.host_id && ['owner', 'admin', 'member'].includes(req.memberRole) && !req.streamientDemoFixtures && !req.session?.impersonating && !req.session?.signupExpiresAt;
}

async function access(req, write = false) {
	if (!member(req) || (write && !canManageTeam(req.memberRole))) throw error(403, 'This action requires a permitted team member.', 'health_forbidden');
	if (!await healthEnabled(req.host_id)) throw error(403, 'Memory Health requires Pro or Team.', 'pro_required');
	const project = objectId(write ? req.body?.project_id : req.query.project_id);
	const row = await Project.findOne({ _id: project, host_id: req.host_id, is_active: true, 'deletion.requested_at': null }).select('_id +health_last_scan').lean();
	if (!row) throw missing();
	return { host_id: req.host_id, project, lastScan: row.health_last_scan || null, canResolve: canManageTeam(req.memberRole) };
}

function notify(issue) {
	emitToTenant(issue.host_id, 'memory-health:changed', { project_id: String(issue.project), id: String(issue._id), revision: issue.revision });
}

function reference(type, doc, excerpt) {
	const body = bodyOf(doc);
	const item = doc.current || doc;
	const material = [item.title, body, doc.source, item.tags].map((s) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : s);
	const fingerprint = createHash('sha256').update(JSON.stringify(material)).digest('hex');
	const quote = typeof excerpt === 'string' && excerpt && body.includes(excerpt) ? excerpt : body;
	return { id: doc._id, type, stamp: doc.updatedAt, version: doc.version, fingerprint, excerpt: quote.slice(0, 480) };
}

// Advance the evidence and its search metadata together, whether a manual scan or the indexer saw the edit first.
async function updateEvidence(issue, fields, unchanged) {
	const { host_id, revision } = issue;
	const update = async (session) => {
		const fresh = await MemoryIssue.findOneAndUpdate({ host_id, _id: issue._id, revision }, { $set: fields, $inc: { revision: 1 } }, { session, returnDocument: 'after' }).select('host_id project revision').lean();
		if (!fresh || issue.status !== 'resolved') return fresh;
		for (const [i, ref] of issue.records.entries()) {
			if (ref.type === 'decision') continue;
			const filter = { _id: ref.id, host_id, 'health.issue': issue._id, 'health.version': ref.stamp };
			const change = unchanged
				? { $set: { 'health.version': fields.records[i].stamp, 'health.peerVersion': fields.records[1 - i].stamp, is_indexed: false } }
				: { $unset: { health: 1 }, $set: { is_indexed: false } };
			await models[ref.type].updateOne(filter, change, { timestamps: false, session });
		}
		return fresh;
	};
	const row = issue.status === 'resolved' ? await MemoryIssue.db.transaction(update) : await update();
	if (row) notify(row);
	return row;
}

export async function recordFinding(host_id, project, docs, finding) {
	if (docs.length !== 2 || docs.some((d) => d.host_id !== host_id || String(d.project) !== String(project) || d.in_trash || !Object.hasOwn(models, d.type) || (d.type === 'decision' && !d.current))) return null;
	const records = docs.map((d, i) => reference(d.type, d, finding.excerpts?.[i]));
	const ids = records.map((r) => r.type + ':' + r.id);
	if (ids[0] === ids[1] || records[1].type === 'decision') return null;
	const scope = { host_id, project, pair: ids.sort().join('/') };
	const prior = await MemoryIssue.findOne(scope).select('host_id records revision status invalidated').lean();
	const fields = { type: finding.type, title: finding.title.slice(0, 240), explanation: finding.explanation.slice(0, 600), suggestion: (finding.suggestion || '').slice(0, 16000), records, status: 'open', invalidated: false };
	if (prior) {
		const ordered = prior.records.map((old) => records.find((r) => r.type === old.type && String(r.id) === String(old.id)));
		if (ordered.some((r, i) => r.stamp < prior.records[i].stamp)) return null;
		if (ordered.every((r, i) => r.fingerprint === prior.records[i].fingerprint && r.version === prior.records[i].version)) {
			if (!prior.invalidated) {
				if (ordered.some((r, i) => +r.stamp !== +prior.records[i].stamp)) await updateEvidence(prior, { records: ordered }, true);
				return null;
			}
			const last = await MemoryIssue.findById(prior._id).select({ history: { $slice: -1 } }).lean();
			if (last?.history?.[0]?.action === 'dismiss') fields.status = 'resolved';
		}
		const row = await updateEvidence(prior, fields, false);
		return row && fields.status === 'open' ? String(row._id) : null;
	}
	try {
		const row = await MemoryIssue.findOneAndUpdate({ ...scope, revision: 0 }, { $set: fields, $inc: { revision: 1 } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: false }).select('_id project host_id revision').lean();
		if (!row) return null;
		notify(row);
		return String(row._id);
	} catch (err) {
		if (err.code === 11000) return null;
		throw err;
	}
}

// Perform the same live source checks before counting and before paginating.
function visible(filter) {
	return [
		{ $match: { ...filter, invalidated: false } },
		...Object.entries(models).map(([type, Model]) => ({ $lookup: {
			from: Model.collection.name, localField: 'records.id', foreignField: '_id', as: type, let: { project: '$project' },
			pipeline: [
				{ $match: { host_id: filter.host_id, ...active(type), $expr: { $eq: ['$project', '$$project'] } } },
				{ $project: { _id: 1, updatedAt: 1, version: 1, type: { $literal: type } } },
			],
		} })),
		{ $match: { $expr: { $allElementsTrue: [{ $map: { input: '$records', as: 'r', in: {
			$anyElementTrue: [{ $map: { input: { $concatArrays: ['$memory', '$notes', '$decision'] }, as: 'd', in: { $and: [
				{ $eq: ['$$d._id', '$$r.id'] }, { $eq: ['$$d.type', '$$r.type'] }, { $eq: ['$$d.updatedAt', '$$r.stamp'] },
				{ $or: [{ $ne: ['$$r.type', 'decision'] }, { $eq: ['$$d.version', '$$r.version'] }] },
			] } } }],
		} } }] } } },
		{ $unset: ['memory', 'notes', 'decision'] },
	];
}

export async function healthCounts(req) {
	if (!member(req) || !await healthEnabled(req.host_id)) return null;
	const projects = await Project.distinct('_id', { host_id: req.host_id, is_active: true, 'deletion.requested_at': null });
	const rows = await MemoryIssue.aggregate([...visible({ host_id: req.host_id, project: { $in: projects }, status: 'open' }), { $group: { _id: '$project', n: { $sum: 1 } } }]);
	return Object.fromEntries(rows.map((row) => [row._id, row.n]));
}

const countStage = { $group: { _id: '$status', n: { $sum: 1 } } };
const countsOf = (rows) => ({ open: 0, resolved: 0, ...Object.fromEntries(rows.map((r) => [r._id, r.n])) });

async function counts({ host_id, project }) {
	return countsOf(await MemoryIssue.aggregate([...visible({ host_id, project }), countStage]));
}

async function present(rows, { host_id, project }, supplied) {
	if (!rows.length) return [];
	const refs = rows.flatMap((row) => row.records);
	const documents = supplied || (await Promise.all(Object.entries(models).map(async ([type, Model]) => {
		const ids = refs.filter((r) => r.type === type).map((r) => r.id);
		if (!ids.length) return [];
		const fields = type === 'decision' ? 'key current version' : 'title owner source git_source.file_path ' + (type === 'notes' ? 'text_content' : 'content');
		const docs = await Model.find({ host_id, project, ...active(type), _id: { $in: ids } }).select('updatedAt ' + fields).lean();
		return docs.map((d) => ({ ...d, type }));
	}))).flat();
	const authors = [...documents.map((doc) => doc.current?.actor || doc.owner), ...rows.flatMap((r) => (r.history || []).map((e) => e.actor))].filter(Boolean);
	const users = await User.find({ _id: { $in: authors } }).select('name').lean();
	const name = (id) => users.find((u) => String(u._id) === String(id))?.name || '';
	return rows.flatMap((row) => {
		const records = row.records.map((ref) => {
			const doc = documents.find((d) => d.type === ref.type && String(d._id) === String(ref.id));
			if (!doc || +doc.updatedAt !== +ref.stamp || doc.version !== ref.version) return null;
			const source = doc.source || doc.git_source?.file_path || '';
			return { id: String(ref.id), type: ref.type, title: doc.current?.title || doc.title, excerpt: ref.excerpt, content: bodyOf(doc).slice(0, 16000), date: ref.stamp.toISOString(), version: ref.version, key: doc.key, author: name(doc.current?.actor || doc.owner), source };
		});
		if (!records.every(Boolean)) return [];
		const { revision, type, status, title, explanation, suggestion, updatedAt } = row;
		const history = (row.history || []).map(({ actor, ...entry }) => ({ ...entry, at: entry.at.toISOString(), actor: name(actor) || 'Former member' }));
		return [{ id: String(row._id), revision, type, status, title, explanation, suggestion, updatedAt: updatedAt.toISOString(), records, history }];
	});
}

export async function listIssues(req) {
	const context = await access(req);
	const { project, host_id, canResolve, lastScan } = context;
	const { type = 'all', status = 'open' } = req.query;
	const page = Number(req.query.page || 1);
	if (!['all', 'conflict', 'duplicate'].includes(type) || !['open', 'resolved'].includes(status) || !Number.isSafeInteger(page) || page < 1 || page > 100000) throw error(400, 'Invalid review filters.');
	const filter = { $match: { status, ...(type !== 'all' && { type }) } };
	const [result] = await MemoryIssue.aggregate([...visible({ host_id, project }), { $facet: {
		counts: [countStage],
		total: [filter, { $count: 'n' }],
		rows: [filter, { $sort: { updatedAt: -1, _id: -1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
	} }]);
	return { issues: await present(result.rows, context), counts: countsOf(result.counts), total: result.total[0]?.n || 0, page, pageSize, canResolve, lastScan };
}

export async function getIssue(req) {
	const context = await access(req);
	const { host_id, project, canResolve } = context;
	const row = await MemoryIssue.findOne({ host_id, project, _id: objectId(req.params.id), invalidated: false }).lean();
	const [issue] = row ? await present([row], context) : [];
	if (!issue) throw missing();
	return { issue, canResolve, counts: await counts(context) };
}

const activeScanTarget = { is_active: true, 'deletion.requested_at': null };
const pendingWorkspace = { ...activeScanTarget, plan: { $in: ['pro', 'team'] }, health_initial_done: null };
const minute = 60_000;

// Manual and initial scans claim the same project. A crashed scan can be reclaimed after five minutes.
async function scanOne(filter, req, workspace) {
	const { host_id } = filter;
	const started = new Date();
	const available = { $or: [
		{ health_scan_started: null },
		{ health_scan_started: { $lte: new Date(+started - 5 * minute) } },
		{ health_scan_started: { $lte: new Date(+started - minute) }, $expr: { $or: [{ $gte: ['$health_last_scan', '$health_scan_started'] }, { $gte: ['$health_scan_failed_at', '$health_scan_started'] }] } },
	] };
	const conditions = [available, availableProject()];
	if (!req) conditions.push({ $or: [{ health_scan_failed_at: null }, { health_scan_failed_at: { $lte: new Date(+started - 5 * minute) } }] });
	// Untried projects come first, then the oldest failed attempts.
	const sort = { health_scan_failed_at: 1, _id: 1 };
	const claimed = await Project.findOneAndUpdate({ ...filter, is_active: true, $and: conditions }, { $set: { health_scan_started: started }, $unset: { deletion: '' } }, { sort, timestamps: false, returnDocument: 'after' }).select('_id +health_last_scan').lean();
	if (!claimed) return null;
	const claim = { ...activeScanTarget, host_id, _id: claimed._id, health_scan_started: started };
	const verify = async () => {
		const allowed = req
			? await TenantMember.exists({ host_id, user: req.userId, role: { $in: ['owner', 'admin'] } }) && await healthEnabled(host_id)
			: await Tenant.exists(workspace);
		if (!allowed) throw error(403, 'Review access is no longer available.', 'health_forbidden');
	};
	let result;
	try {
		result = await scanProject({ host_id, project: String(claimed._id) }, req, async () => {
			await verify();
			if (!await Project.exists(claim)) throw missing();
		});
		await verify();
	} catch (err) {
		await Project.updateOne(claim, { $set: { health_scan_failed_at: started } }, { timestamps: false });
		throw err;
	}
	// A partial lookup retains deterministic findings without changing the last complete scan.
	const update = result.incomplete
		? { $set: { health_scan_failed_at: started }, $unset: {} }
		: { $set: { health_last_scan: started }, $unset: { health_scan_failed_at: 1 } };
	if (!req) update.$unset.health_scan_started = 1;
	const saved = await Project.updateOne(claim, update, { timestamps: false });
	if (!saved.matchedCount) throw missing();
	if (result.incomplete) return { ...result, lastScan: claimed.health_last_scan || null };
	emitToTenant(host_id, 'memory-health:changed', { project_id: String(claimed._id), lastScan: started.toISOString() });
	return { ...result, lastScan: started };
}

// Rotate through pending workspaces so one failed or unusually large project cannot block the rest.
let afterWorkspace;
export async function runInitialScans() {
	const filter = afterWorkspace ? { ...pendingWorkspace, _id: { $gt: afterWorkspace } } : pendingWorkspace;
	const workspaces = await Tenant.find(filter).select('host_id +health_paid_since').sort({ _id: 1 }).limit(10).lean();
	afterWorkspace = undefined;
	let scanned = 0;
	let failures = 0;
	for (const { _id, host_id, health_paid_since } of workspaces) {
		const workspace = { ...pendingWorkspace, _id, host_id, health_paid_since: health_paid_since ?? null };
		// A deletion request may still be rejected. Skip the claim but keep active projects pending.
		const due = [{ health_last_scan: null }];
		if (health_paid_since) due.push({ health_last_scan: { $lt: health_paid_since } });
		const pending = { host_id, is_active: true, $or: due };
		try {
			await withTenantWork(host_id, async () => {
				if (!await Tenant.exists(workspace)) return;
				if (await scanOne(pending, null, workspace)) scanned++;
				if (!await Project.exists(pending)) await Tenant.updateOne(workspace, { $set: { health_initial_done: true } }, { timestamps: false });
			});
		} catch (err) {
			failures++;
			log.warn({ host_id, code: err.code }, 'Initial Memory Health scan will retry');
		}
		if (scanned + failures >= 3 || workspaces.length === 10) afterWorkspace = _id;
		if (scanned + failures >= 3) break;
	}
	return scanned;
}

export async function runScan(req) {
	const context = await access(req, true);
	const { host_id, project } = context;
	const scan = await scanOne({ _id: project, host_id }, req);
	if (!scan) throw error(429, 'A scan is running or ran recently. Try again in a minute.', 'scan_rate_limit');
	const { checked, lastScan, ids, incomplete } = scan;
	const [result] = await MemoryIssue.aggregate([...visible({ host_id, project }), { $facet: {
		counts: [countStage],
		created: [{ $match: { _id: { $in: ids.map(objectId) }, status: 'open' } }, { $count: 'n' }],
	} }]);
	return { checked, lastScan, incomplete, created: result.created[0]?.n || 0, counts: countsOf(result.counts) };
}

function text(value, maxLength) {
	const clean = typeof value === 'string' && sanitizeText(value).trim();
	if (!clean || clean.length > maxLength) throw error(400, 'Enter a value of up to ' + maxLength + ' characters.');
	return clean;
}

function review(row, data, actor) {
	const { action } = data;
	const decision = row.records[0].type === 'decision';
	const allowed = row.status === 'resolved' ? ['undo'] : row.type === 'duplicate' ? ['dismiss', 'merge', 'separate'] : ['dismiss', 'keep', 'scope', 'proposal', ...(decision ? ['replace'] : [])];
	if (!allowed.includes(action)) throw error(400, 'Choose an available review action.');
	const entry = { action, actor, at: new Date(), reason: text(data.reason, 500), versions: row.records.map(version) };
	if (action === 'merge') {
		if (data.primary !== 0 && data.primary !== 1) throw error(400, 'Select a primary record.');
		entry.primary = data.primary;
	}
	if (action === 'merge' || action === 'replace') entry.content = text(data.content, 16000);
	if (action === 'scope') {
		if (!Array.isArray(data.scopes) || data.scopes.length !== 2) throw error(400, 'Provide two scopes.');
		entry.scopes = data.scopes.map((s) => text(s, 120));
		if (entry.scopes[0].toLowerCase() === entry.scopes[1].toLowerCase()) throw error(400, 'Use different scopes.');
	}
	return entry;
}

function overlay(row, entry, i) {
	const { action, content, scopes, primary } = entry;
	const roles = { merge: primary === i ? 'primary' : 'merged', keep: i ? 'historical' : 'current', scope: 'scoped', proposal: i ? 'proposal' : 'current', replace: 'historical' };
	const role = roles[action];
	if (!role) return;
	const peer = row.records[1 - i];
	const value = { issue: row._id, role, version: row.records[i].stamp, peer: peer.id, peerType: peer.type, peerVersion: peer.stamp };
	if (role === 'primary') value.content = content;
	if (scopes) value.scope = scopes[i];
	if (peer.type === 'decision') {
		value.decision = peer.id;
		value.decisionVersion = peer.version;
		if (scopes) value.decisionScope = scopes[0];
	}
	return value;
}

async function refreshIndex(host_id, docs) {
	for (const doc of docs) {
		try {
			await indexDocument(host_id, doc.type, doc);
		} catch (err) {
			log.warn({ err, host_id, id: doc._id }, 'Memory Health index refresh deferred to the indexer');
		}
	}
}

async function commitReview(req, context, session) {
	const { host_id, project } = context;
	const memberFilter = { host_id, user: req.userId, role: { $in: ['owner', 'admin'] } };
	const membership = await TenantMember.updateOne(memberFilter, { $inc: { __v: 1 } }, { session, timestamps: false });
	const tenant = await Tenant.updateOne({ host_id, is_active: true, 'deletion.requested_at': null, plan: { $in: ['pro', 'team'] } }, { $inc: { __v: 1 } }, { session, timestamps: false });
	if (!membership.matchedCount || !tenant.matchedCount) throw error(403, 'Review access is no longer available.', 'health_forbidden');
	const filter = { host_id, project, _id: objectId(req.params.id) };
	if (!Number.isSafeInteger(req.body.revision)) throw error(400, 'Provide the issue revision.');
	const row = await MemoryIssue.findOneAndUpdate({ ...filter, invalidated: false, revision: req.body.revision }, { $inc: { revision: 1 } }, { session, returnDocument: 'after' }).lean();
	if (!row) throw changed();
	const entry = review(row, req.body, req.userId);
	const undo = entry.action === 'undo';
	const previous = row.history?.at(-1);
	const affectsSearch = !['dismiss', 'separate'].includes(undo ? previous.action : entry.action);
	const reindex = (undo ? previous.action : entry.action) === 'merge';
	const docs = [];
	for (const [i, ref] of row.records.entries()) {
		const source = { _id: ref.id, host_id, project, updatedAt: ref.stamp, ...active(ref.type) };
		const update = { $inc: { __v: 1 } };
		if (ref.type === 'decision') source.version = ref.version;
		else if (affectsSearch) {
			// Never let a second issue silently supersede a reviewed merge or proposal.
			if (undo) {
				source['health.issue'] = row._id;
				update.$unset = { health: 1 };
			} else {
				source.$or = [{ health: null }, { 'health.issue': row._id }];
				update.$set = { health: overlay(row, entry, i) };
			}
			if (reindex) update.$set = { ...update.$set, is_indexed: false };
		}
		const query = models[ref.type].findOneAndUpdate(source, update, { timestamps: false, session, returnDocument: 'after' });
		if (ref.type === 'decision' && undo && previous.action === 'replace') query.select({ current: 1, key: 1, version: 1, history: { $elemMatch: { version: ref.version - 1 } } });
		let doc = await query.lean();
		if (!doc) throw changed();
		if (entry.primary === i) {
			entry.primaryId = ref.id;
			entry.primaryTitle = doc.title;
		}
		if (ref.type === 'decision' && (entry.action === 'replace' || (undo && previous.action === 'replace'))) {
			entry.previousContent = doc.current.content;
			let replacement = { ...doc.current, content: entry.content };
			if (undo) {
				replacement = doc.history?.[0];
				if (!replacement || doc.version !== previous.decisionVersion) throw changed();
			}
			doc = await changeDecision(host_id, req.userId, project, doc.key, { ...replacement, expected_version: ref.version }, { session });
			entry.decisionVersion = doc.version;
			row.records[i] = reference(ref.type, doc);
		}
		docs.push({ ...doc, type: ref.type });
	}
	const status = undo ? 'open' : 'resolved';
	const updated = await MemoryIssue.findOneAndUpdate({ ...filter, revision: row.revision }, { $set: { records: row.records, status }, $push: { history: entry } }, { session, returnDocument: 'after' }).lean();
	if (!updated) throw changed();
	if (!entry.decisionVersion) await invalidateMcpCursors(host_id, session);
	return { updated, docs, reindex, decisionChanged: !!entry.decisionVersion };
}

export async function resolveIssue(req) {
	const context = await access(req, true);
	const write = await acquireProjectWrite(req.host_id, context.project);
	let result;
	try {
		result = await write.publish((session) => commitReview(req, context, session));
	} finally {
		await write.release();
	}
	const { updated, docs, reindex, decisionChanged } = result;
	notify(updated);
	if (reindex) await refreshIndex(req.host_id, docs);
	if (decisionChanged) void scanChanged(req.host_id, 'decision', [docs[0]]);
	const [issue] = await present([updated], context, docs);
	return { issue, counts: await counts(context), canResolve: true };
}

// Source edits invalidate both sides of an earlier resolution, including a moved or trashed peer.
export async function reconcileHealth(host_id, type, docs) {
	if (!Object.hasOwn(models, type) || !docs.length) return;
	const changedDocs = new Map(docs.map((doc) => [String(doc._id), doc]));
	const issues = await MemoryIssue.find({ host_id, invalidated: false, 'records.id': { $in: docs.map((doc) => doc._id) } }).select('_id host_id project records status revision').lean();
	for (const issue of issues) {
		const records = issue.records.map((ref) => {
			const doc = ref.type === type && changedDocs.get(String(ref.id));
			if (!doc || +doc.updatedAt <= +ref.stamp) return ref;
			if (String(doc.project) !== String(issue.project) || doc.in_trash || (type === 'decision' && !doc.current)) return null;
			return reference(type, doc, ref.excerpt);
		});
		if (records.every((r, i) => r === issue.records[i])) continue;
		const unchanged = records.every((r, i) => r && r.fingerprint === issue.records[i].fingerprint && r.version === issue.records[i].version);
		await updateEvidence(issue, unchanged ? { records } : { invalidated: true }, unchanged);
	}
}

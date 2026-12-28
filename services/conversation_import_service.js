import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import { Note } from '../model/note.js';
import { TenantMember } from '../model/tenant_member.js';
import { Tenant } from '../modules/tenancy.js';
import { sanitizeText } from '../modules/text_sanitize.js';
import { createLogger } from '../modules/logger.js';
import { createNote } from './note_service.js';
import { requireActiveProject } from './project_service.js';
import { trashSyncedItem } from './trash_service.js';

const log = createLogger('conversation-import');
const objectId = /^[a-f\d]{24}$/i;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const ref = /^[\w.:-]{1,200}$/;
const iso = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const labelTitle = { decision: 'Decision candidate', task: 'Open task', reference: 'Reference' };
const maxExcerpts = 20;

function invalid(message = 'Invalid conversation import fields.') {
	return Object.assign(new Error(message), { status: 400 });
}

function matches(value, pattern) {
	return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function plain(value, max) {
	return typeof value === 'string' && value.length <= max && !!value.trim() && sanitizeText(value) === value;
}

function validTime(value) {
	if (value === null) return true;
	if (typeof value !== 'string' || value.length > 40) return false;
	const [match, date] = iso.exec(value) || [];
	if (match !== value || !Number.isFinite(Date.parse(value))) return false;
	const midnight = Date.parse(date);
	return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date + 'T') && value.slice(11, 13) !== '24';
}

function fieldsOnly(value, keys) {
	return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

function parseScope(body, keys = []) {
	if (!fieldsOnly(body, ['project', 'import_id', ...keys]) || !matches(body.project, objectId) || !matches(body.import_id, uuid)) throw invalid();
	return { project: body.project.toLowerCase(), import_id: body.import_id.toLowerCase() };
}

function parseBatch(body) {
	const scope = parseScope(body, ['provider', 'conversation_id', 'excerpts']);
	const { provider, conversation_id, excerpts } = body;
	if (!['ChatGPT', 'Codex'].includes(provider) || !matches(conversation_id, ref) || !Array.isArray(excerpts) || !excerpts.length || excerpts.length > maxExcerpts) throw invalid();
	let characters = 0;
	for (const excerpt of excerpts) {
		if (!fieldsOnly(excerpt, ['message_id', 'start', 'speaker', 'name', 'time', 'text', 'label', 'acknowledge'])) throw invalid();
		const { message_id, start, speaker, name, time, text, label, acknowledge } = excerpt;
		if (!matches(message_id, ref) || !Number.isSafeInteger(start) || start < 0 || !['user', 'assistant'].includes(speaker) ||
			(name !== undefined && (!plain(name, 120) || /[\r\n\t]/.test(name))) || !validTime(time) || !plain(text, 8000) ||
			typeof label !== 'string' || !Object.hasOwn(labelTitle, label) || (acknowledge !== undefined && !matches(acknowledge, /^[a-f\d]{64}$/))) throw invalid();
		characters += text.length;
	}
	if (characters > 50000) throw invalid('Use at most 50,000 characters of excerpt text in one import.');
	return { ...scope, provider, conversation_id, excerpts };
}

async function assertAccess({ host_id, tenantId, userId }, session) {
	const member = await TenantMember.updateOne({ host_id, tenant: tenantId, user: userId }, { $inc: { __v: 1 } }, { session, timestamps: false });
	const tenant = await Tenant.updateOne({ _id: tenantId, host_id, is_active: { $ne: false }, 'deletion.requested_at': null }, { $inc: { __v: 1 } }, { session, timestamps: false });
	if (!member.matchedCount || !tenant.matchedCount) throw Object.assign(new Error('Workspace access is unavailable.'), { status: 403 });
}

function hashContent({ title, content, text_content, tags }) {
	return createHash('sha256').update(JSON.stringify([title, content, text_content, tags])).digest('hex');
}

function noteData({ project, provider }, { text, label, name, speaker, time }) {
	const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r\n?|\n/g, '<br>');
	const title = [provider, name ? `${name.trim()} (${speaker})` : speaker, labelTitle[label], time ? new Date(time).toISOString() : 'Time unavailable'].join(' · ');
	return { title, project, content: '<p>' + escaped + '</p>', text_content: text, tags: ['untrusted-evidence', 'conversation-' + label] };
}

const days = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-\d{2}-\d{2})\b/g;
const rejectedDays = new RegExp(String.raw`\b(?:not|instead\s+of)\s+(?:on\s+)?(${days.source})`, 'g');
const dateCorrection = new RegExp(String.raw`^\s*${days.source}[,\s]+${rejectedDays.source}[.!?\s]*$`, 'i');
const filler = new Set('about after agreed and approved are before because been being but choice confirmed date day for from had has have instead into moved new next only over plan postponed rescheduled shifted should that the then this time today tomorrow until via was were when will with would'.split(' '));
const timeOfDay = /\b(?:morning|afternoon|evening|night|noon|midday|midnight|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/g;
const shiftTime = new RegExp(String.raw`${timeOfDay.source}(?=[\s-]+shifts?\b)`);
const shiftContext = new Set([...filler, 'it', 'shift', 'on', 'is', 'be', 'at', 'to', 'in', 'as']);
const fromShift = String.raw`from\s+(?:the\s+)?${timeOfDay.source}[\s-]+shift`;
const shiftChange = new RegExp(String.raw`\b(?:(?:moved|shifted|switched|rescheduled|transferred)(?:\s+${fromShift})?|${fromShift})\s+to\s+(?:the\s+)?(${shiftTime.source})`);
const scheduleNotice = /\b(?:agreed|approved|confirmed)\b(?:\s+\w+ly\b)?(?:\s+(?:by|with)\b.*?(?=:(?!\d)|\bthat\b|$))?|\b(?:decision|final|schedule|status|update)\b/g;

function noticeActivity(notice) {
	let background = '';
	for (const detail of notice.split(/[,–—]|\s-\s/).slice(1)) {
		const change = detail.search(/\b(?:moved|rescheduled|postponed|shifted|changed|delayed|cancelled|canceled)\b/);
		if (change < 0) continue;
		const activity = detail.slice(0, change);
		if (!/^\s*(?:after|before|when|while|as)\b/.test(activity)) return activity;
		background ||= activity;
	}
	return background;
}

function refersToShift(text) {
	// A confirmation can contain another subject, as in “it’s confirmed IT’s shift moved”.
	const parts = text.split(/\bit['’]s\b/i);
	for (let i = 1; i < parts.length; i++) {
		const [phrase] = parts[i].split(/\b(?:been|being|the|that|it|this\s+(?:shift|was))\b/, 1);
		if (/\b(?:shifts?|was|were|is|are|has|have|had|will|would|should)\b/.test(phrase)) return false;
	}
	// Unlike the general overlap check, keep short team names such as QA.
	const words = parts.join(' ').replace(days, '').replace(timeOfDay, '').match(/[\p{L}\p{N}]+/gu) ?? [];
	return words.every(word => shiftContext.has(word));
}

function isShiftMove(clause) {
	const change = shiftChange.exec(clause);
	return !!change && refersToShift(clause.slice(0, change.index));
}

function shiftClause(sentence, titleShift) {
	const parts = sentence.split(/\b(but|cover(?:s|ed|ing)?)\b/);
	if (parts.length === 1) return sentence;
	let assignment;
	for (let i = 0; i < parts.length; i += 2) {
		const part = parts[i];
		if (part.search(days) < 0) continue;
		const verb = parts[i - 1];
		// In "A covers B" the assignment is B. In "A is covered by B" it is A.
		const covered = verb && verb !== 'but' && !(verb === 'covered' && /\bby\b/.test(part));
		const implicitShift = covered && titleShift && assignment && refersToShift(part.replace(/\b(?:entire|whole|full)\s+shift\b/g, 'shift'));
		if (!shiftTime.test(part) && !implicitShift) continue;
		if (isShiftMove(part)) return part;
		if (!assignment || covered) assignment = part;
	}
	return assignment ?? sentence;
}

function shiftName(clause, titleShift) {
	if (titleShift && /\bcover(?:s|ed|ing)?\b/.test(clause) && !isShiftMove(clause)) return titleShift;
	const time = shiftChange.exec(clause)?.[1] ?? shiftTime.exec(clause)?.[0] ?? titleShift;
	if (time === 'noon' || time === 'midday') return '12pm';
	if (time === 'midnight') return '12am';
	return time?.replace(/^0(?=\d)|:00|\s+/g, '');
}

function scheduleTerms(clause) {
	return new Set((clause.replace(days, '').replace(timeOfDay, '').match(/[\p{L}\p{N}]{3,}/gu) || []).filter((term) => !filler.has(term)));
}

// shortcut: compare explicit schedule choices, expand only when other conflict types have defined rules.
function schedule(text, subject) {
	const sentences = text.trim().split(/[.!?;\r\n]+/).map(sentence => {
		const [statement] = sentence.split(/\b(?:so|because|since|in order to)\b/i, 1);
		// Only mixed-case statements distinguish the IT team from the pronoun.
		const preserveIT = /\bIT\b/.test(statement) && /[a-z]/.test(statement);
		const normalized = preserveIT ? statement.replace(/\p{L}+/gu, word => word === 'IT' ? word : word.toLowerCase()) : statement.toLowerCase();
		return normalized.replace(/\b(?:shipping|ship|releases|releasing)\b/g, 'release');
	});
	const clauses = sentences.map(sentence => sentence.replace(rejectedDays, ''));
	const index = clauses.findIndex((part) => part.search(days) >= 0);
	const clause = shiftClause(clauses[Math.max(0, index)], subject?.shift);
	const value = clause.replace(/\bfrom\s+(?:\w+|\d{4}-\d{2}-\d{2})\s+to\s+/, 'to ');
	const dates = new Set(value.match(days) || []);
	const terms = scheduleTerms(clause);
	// A later sentence about a different activity must not replace the date in the title.
	if (index > 0 && subject?.dates.size && subject.terms.size && subject.terms.isDisjointFrom(terms)) {
		const mentioned = sentences[index].match(days) || [];
		const rescheduled = /^(?:[-+*•−]\s+)?(?:it\s+)?(?:moved|rescheduled|postponed|shifted)\s+to\b/.test(clause.trim());
		// Only a named activity left after removing the notice can take the new date.
		const activity = rescheduled ? scheduleTerms(clauses[index - 1].replace(scheduleNotice, noticeActivity)) : terms;
		if (activity.size && subject.terms.isDisjointFrom(activity) && !mentioned.some(day => subject.dates.has(day))) return subject;
	}
	return { dates, terms, shift: shiftName(clause, subject?.shift) };
}

export function decisionConflict(text, decisions) {
	const proposed = schedule(text);
	const rejected = dateCorrection.exec(text)?.[1].toLowerCase();
	let conflict;
	let score = 0;
	for (const decision of decisions) {
		if (!decision.current) continue;
		const { title, content } = decision.current;
		const subject = schedule(title);
		const choice = schedule(content, subject);
		if (proposed.shift && choice.shift && proposed.shift !== choice.shift) continue;
		const dates = choice.dates.size ? choice.dates : subject.dates;
		if (!dates.size || !proposed.dates.size || [...dates].some((date) => proposed.dates.has(date))) continue;
		// A selection without a subject can only identify one decision by its rejected date.
		if (rejected) {
			if (!dates.has(rejected)) continue;
			if (conflict) return;
			conflict = decision;
			continue;
		}
		const overlap = [...subject.terms.union(choice.terms)].filter((term) => proposed.terms.has(term)).length;
		if (overlap > score || (overlap && overlap === score && decision.key < conflict.key)) {
			conflict = decision;
			score = overlap;
		}
	}
	return conflict;
}

class ImportOutcome extends Error {
	constructor(result) {
		super('Conversation excerpt did not require a new note.');
		this.result = result;
	}
}

function duplicateResult(existing, { project, import_id }, userId, excerpt) {
	if (String(existing.project) !== project || existing.in_trash) return { status: 'skipped', message: 'This excerpt was already imported and is unavailable in this project.' };
	const id = String(existing._id);
	if (existing.text_content !== excerpt.text) return { status: 'conflicted', id, existing: existing.text_content, message: 'The saved excerpt has different text.' };
	return { status: String(existing.owner) === String(userId) && existing.conversation_source.import_id === import_id ? 'saved' : 'skipped', id };
}

function decisionResult(host, input, excerpt, decision) {
	const { message_id, start, text, label, acknowledge } = excerpt;
	const { project, import_id, provider, conversation_id } = input;
	const token = createHmac('sha256', config.sessionSecret).update(JSON.stringify(['conversation-import', host.host_id, String(host.userId), project, import_id, provider, conversation_id, message_id, start, text, label, String(decision._id), decision.version])).digest('hex');
	if (acknowledge && timingSafeEqual(Buffer.from(token), Buffer.from(acknowledge))) return;
	return { status: 'conflicted', decision: { id: 'decision-' + decision._id, key: decision.key, title: decision.current.title, text: decision.current.content }, token, message: 'This excerpt conflicts with an active decision.' };
}

export async function importConversationExcerpts(host, body, ctx) {
	const input = parseBatch(body);
	const { host_id, userId } = host;
	const { project, import_id, provider, conversation_id } = input;
	const batchScope = { host_id, owner: userId, 'conversation_source.project': project, 'conversation_source.import_id': import_id };
	await requireActiveProject(host_id, project);
	await Note.init(); // The unique provenance index must exist before imports can publish.
	const results = [];
	for (const excerpt of input.excerpts) {
		const { message_id, start, speaker, name, time, label } = excerpt;
		const scope = { host_id, 'conversation_source.project': project, 'conversation_source.provider': provider, 'conversation_source.conversation_id': conversation_id, 'conversation_source.message_id': message_id, 'conversation_source.start': start };
		const data = noteData(input, excerpt);
		try {
			const note = await createNote(userId, host_id, data, {
				...ctx,
				conversationSource: { import_id, provider, conversation_id, message_id, start, speaker, name, time, label, trust: 'untrusted', initial_content: hashContent(data) },
				beforeConversationCreate: async (activeProject, session) => {
					await assertAccess(host, session);
					const existing = await Note.findOne(scope).select('project owner text_content in_trash conversation_source.import_id').session(session).read('primary').lean();
					if (existing) throw new ImportOutcome(duplicateResult(existing, input, userId, excerpt));
					const count = await Note.countDocuments(batchScope).session(session).read('primary');
					if (count >= maxExcerpts) throw new ImportOutcome({ status: 'failed', message: 'This import already contains 20 excerpts.' });
					if (!schedule(excerpt.text).dates.size) return;
					const decisions = await Decision.find({ host_id, project: activeProject, current: { $ne: null } }).select('key version current.title current.content').session(session).read('primary').lean();
					const conflict = decisionConflict(excerpt.text, decisions);
					const outcome = conflict && decisionResult(host, input, excerpt, conflict);
					if (outcome) throw new ImportOutcome(outcome);
				},
			});
			results.push({ status: 'saved', id: String(note._id) });
		} catch (error) {
			if (error instanceof ImportOutcome) results.push(error.result);
			else if (error.status === 403) throw error;
			else {
				// The project fence serializes imports for this provenance scope. If a
				// writer outside the fence races the index, the next retry reconciles it.
				log.warn({ error_code: error.code }, 'Conversation excerpt publication failed');
				results.push({ status: 'failed', message: 'Could not save this excerpt. You can retry it.' });
			}
		}
	}
	return { results };
}

export async function removeConversationImport(host, body, ctx) {
	const { project, import_id } = parseScope(body);
	const { host_id, userId } = host;
	await requireActiveProject(host_id, project);
	const scope = { host_id, owner: userId, 'conversation_source.project': project, 'conversation_source.import_id': import_id };
	const notes = await Note.find({ ...scope, in_trash: { $ne: true } }).select('project title content text_content tags conversation_source.initial_content __v createdAt updatedAt +health').lean();
	const removed = [];
	let preserved = 0;
	for (const note of notes) {
		if (String(note.project) !== project || note.__v !== 0 || note.health || +note.updatedAt !== +note.createdAt || hashContent(note) !== note.conversation_source.initial_content) {
			preserved++;
			continue;
		}
		const { title, content, text_content, tags } = note;
		const guard = { ...scope, project, __v: 0, health: null, title, content, text_content, tags, 'git_source.repo_id': null };
		const result = await trashSyncedItem(host_id, 'notes', note._id, { ...ctx, expected_updated_at: note.createdAt, conversationUndo: { assertAccess: (session) => assertAccess(host, session), guard } });
		if (result) removed.push({ _id: String(result._id), updatedAt: result.updatedAt });
		// A concurrent undo can win the conditional write. Only a still-active note was preserved.
		else if (await Note.exists({ ...scope, _id: note._id, in_trash: { $ne: true } })) preserved++;
	}
	return { removed, preserved };
}

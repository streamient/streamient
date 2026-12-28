import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../apps/mcp/lib/registration.js';
import { parseConversations } from '../public/js/conversation_parser.js';
import { noHealth } from './helpers/no-health.js';
import config from '../config.js';
import { Decision } from '../model/decision.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { GraphLink } from '../model/graph_link.js';
import { TenantMember } from '../model/tenant_member.js';
import mongoose from '../model/mongoose.js';
import { Tenant, accountWork } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient, toIndexDocs, searchMcp } from '../modules/typesense.js';
import { AuditLog } from '../model/audit_log.js';
import { isExpensiveApi } from '../middleware/rate_limit.js';
import { createNote, getNote } from '../services/note_service.js';
import { projectWork } from '../services/project_service.js';
import { decisionConflict, importConversationExcerpts, removeConversationImport } from '../services/conversation_import_service.js';
import router from '../routes/api.js';

const oid = () => new mongoose.Types.ObjectId().toString();
const host = { host_id: 'synthetic-conversation-import', tenantId: oid(), userId: oid() };
const context = { user_id: host.userId, channel: 'web' };
const project = oid();
const draft = { project, import_id: randomUUID(), provider: 'ChatGPT', conversation_id: 'test:one' };
const example = { message_id: 'message-1', start: 10, speaker: 'user', name: 'Jamie', time: '2026-12-29T10:21:32+02:00', text: 'Move the release to Tuesday so Support can rehearse on Monday', label: 'decision' };
const approved = { _id: oid(), key: 'release-day', version: 1, current: { title: 'Release day', content: 'Release Wednesday' } };
const record = (excerpts = [example], overrides = {}) => ({ ...draft, ...overrides, excerpts });
const query = (value) => ({ select() { return this; }, session() { return this; }, read() { return this; }, lean: async () => value() });

function fixture(t) {
	const rows = [];
	const decisions = [structuredClone(approved)];
	const state = { access: true, decisionsRead: 0, batchReads: 0, trashAttempts: 0 };
	const wants = (filter, name, field) => filter['conversation_source.' + name] === field;
	const batchRows = (filter) => rows.filter((row) => row.host_id === filter.host_id && filter.owner === row.owner && ['project', 'import_id'].every((name) => wants(filter, name, row.conversation_source?.[name])));
	t.mock.method(Project, 'findOneAndUpdate', (filter) => query(() => filter.host_id === host.host_id && filter.is_active === true && filter._id === project ? { _id: project } : null));
	let next = Promise.resolve();
	t.mock.method(projectWork, 'acquire', async (hostId, projectId) => {
		assert.equal(hostId, host.host_id);
		assert.equal(projectId, project);
		return { projectId, release: async () => {}, publish(callback) { const result = next.then(() => callback('project-transaction')); next = result.catch(() => {}); return result; } };
	});
	t.mock.method(TenantMember, 'updateOne', async (filter, _update, options) => {
		assert.equal(filter.host_id, host.host_id);
		assert.equal(filter.tenant, host.tenantId);
		assert.equal(filter.user, host.userId);
		assert.ok(options.session);
		return { matchedCount: Number(state.access) };
	});
	t.mock.method(Tenant, 'updateOne', async (filter) => ({ matchedCount: Number(filter.host_id === host.host_id) }));
	t.mock.method(Decision, 'find', (filter) => {
		assert.deepEqual(filter, { host_id: host.host_id, project, current: { $ne: null } });
		state.decisionsRead++;
		return query(() => decisions);
	});
	t.mock.method(Decision, 'create', () => assert.fail('Import must never create decisions'));
	t.mock.method(Note, 'init', async () => {});
	t.mock.method(Note, 'findOne', (filter) => query(() => rows.find((row) => row.host_id === filter.host_id &&
		['project', 'provider', 'conversation_id', 'message_id', 'start'].every((name) => wants(filter, name, row.conversation_source?.[name])))));
	t.mock.method(Note, 'find', (filter) => query(() => {
		state.batchReads++;
		return batchRows(filter).filter((row) => !row.in_trash).map((item) => structuredClone(item));
	}));
	t.mock.method(Note, 'countDocuments', (filter) => ({ session() { return this; }, read: async () => batchRows(filter).length }));
	t.mock.method(Note, 'create', async ([payload], options) => {
		assert.equal(options.session, 'project-transaction');
		const now = new Date();
		const item = { _id: oid(), ...payload, createdAt: now, updatedAt: now, __v: 0 };
		if (state.failMessage === payload.conversation_source?.message_id && state.failMessage) throw new Error('Persistence failed');
		rows.push(item);
		return [item];
	});
	t.mock.method(Note, 'exists', filter => batchRows(filter).some(row => row._id === filter._id && !row.in_trash));
	t.mock.method(Note, 'findOneAndUpdate', async (filter, update, options) => {
		state.trashAttempts++;
		assert.equal(options.session, 'trash-transaction');
		const row = rows.find((item) => item._id === filter._id);
		if (state.changeOnTrash) state.changeOnTrash(row);
		if (row.in_trash || row.__v !== filter.__v || row.health || row.git_source || +row.updatedAt !== +filter.updatedAt || row.project !== filter.project ||
			row.text_content !== filter.text_content || row.owner !== filter.owner || !wants(filter, 'import_id', row.conversation_source.import_id)) return null;
		Object.assign(row, update.$set);
		return row;
	});
	t.mock.method(GraphLink, 'deleteMany', async (filter, options) => {
		assert.equal(filter.host_id, host.host_id);
		assert.equal(options.session, 'trash-transaction');
		return { deletedCount: 0 };
	});
	t.mock.method(mongoose.connection, 'transaction', (callback) => callback('trash-transaction'));
	t.mock.method(accountWork, 'acquire', async () => async () => {});
	t.mock.method(AuditLog, 'create', async () => {});
	t.mock.property(config.obsidian, 'enabled', false);
	t.mock.property(config.socketIO, 'adapter', 'memory');
	t.mock.method(getTypesenseClient(), 'collections', () => { throw Object.assign(new Error('Synthetic index unavailable'), { code: 'synthetic' }); });
	return { rows, decisions, state };
}

test('matches the proposed release day before the rationale, with stable strongest matching', () => {
	const unrelated = { ...approved, key: 'support', current: { title: 'Escalation schedule', content: 'Escalate Monday' } };
	const weaker = { ...approved, key: 'general', current: { title: 'Ship', content: 'Ship Friday' } };
	assert.equal(decisionConflict(example.text, [unrelated, approved]), approved);
	assert.equal(decisionConflict('Move the release from Wednesday to Tuesday', [approved]), approved);
	assert.equal(decisionConflict('Release Wednesday so Support can rehearse Tuesday', [approved]), undefined);
	assert.equal(decisionConflict('Ship the Android release Tuesday', [unrelated, weaker, { ...approved, current: { ...approved.current, title: 'Android release' } }]).key, approved.key);
});

test('compares the selected date and ignores explicitly rejected alternatives', () => {
	for (const text of ['Release Tuesday, not Wednesday', 'Release Tuesday instead of Wednesday', 'Not Wednesday, release Tuesday', 'Instead of Wednesday, release Tuesday', 'New plan. Release Tuesday.']) {
		assert.equal(decisionConflict(text, [approved]), approved, text);
	}
	for (const text of ['Release Wednesday, not Tuesday', 'Release Wednesday instead of Tuesday', 'Not Tuesday, release Wednesday', 'Release not on Tuesday', 'Release Tuesday or Wednesday']) {
		assert.equal(decisionConflict(text, [approved]), undefined, text);
	}
	const dated = { ...approved, current: { ...approved.current, content: 'Release 2026-12-30' } };
	assert.equal(decisionConflict('Release 2026-12-29, not 2026-12-30', [dated]), dated);
	assert.equal(decisionConflict('Move the release from 2026-12-30 to 2026-12-29', [dated]), dated);
});

test('a rehearsal date cannot replace the approved release date in the title', async t => {
	const { rows, decisions } = fixture(t);
	decisions[0].current = { title: 'Release Wednesday', content: 'The release date is final. Support rehearses Monday.' };
	const texts = ['Release Monday', 'Release Wednesday', 'Release Monday instead of Wednesday'];
	const { results } = await importConversationExcerpts(host, record(texts.map((text, i) => ({ ...example, message_id: 'day-' + i, text }))), context);
	assert.deepEqual(results.map(row => row.status), ['conflicted', 'saved', 'conflicted']);
	assert.deepEqual(rows.map(row => row.text_content), ['Release Wednesday']);
	for (const i of [0, 2]) {
		assert.ok(results[i].token);
		assert.equal(results[i].decision.title, 'Release Wednesday');
	}
	assert.equal(decisionConflict('Support rehearses Monday', decisions), undefined);
	decisions[0].current.content = 'Confirmed. Support rehearses Monday so the team is ready Wednesday.';
	assert.equal(decisionConflict('Release Monday', decisions), decisions[0]);
});

const formattedChanges = [
	'Confirmed by the team at 10:30 UTC, after the venue changed, the release was postponed. It moved to Friday.',
	'Confirmed by the team. Moved to Friday.',
	'Confirmed by the team: it was postponed. It moved to Friday.',
	'Confirmed with Support that it has been postponed. It moved to Friday.',
	'Confirmed by the team at 10:30 UTC. Moved to Friday.',
	'Confirmed by the team at 10:30 UTC, with Alice and Bob. Moved to Friday.',
	'Confirmed by Alice at 10:30 UTC, Bob at 11:00 UTC, and Carol at noon. Moved to Friday.',
	'Confirmed by the team at 10:30 UTC, via email. Moved to Friday.',
	'Confirmed by Alice, Bob and Carol. Moved to Friday.',
	'Confirmed by Alice, Bob and Carol that it has been postponed. It moved to Friday.',
	'Confirmed by Alice, Bob and Carol: it was postponed. It moved to Friday.',
	'Confirmed by Alice, Bob and Carol at 10:30 UTC, it was postponed. It moved to Friday.',
	'Confirmed unanimously. Moved to Friday.',
	'Schedule update:\n- Moved to Friday.',
	'Final decision. It moved to Friday.',
	'Confirmed. Moved to Friday.', 'Confirmed.\n- Moved to Friday.', 'Confirmed. It moved to Friday.', 'Confirmed.\n− Moved to Friday.',
];

test('explicit changes can still supersede a dated title', () => {
	for (const content of ['New plan. Release moved to Friday.', 'Moved from Wednesday to Friday.', 'Friday instead of Wednesday.', 'Confirmed. Friday, not Wednesday.', 'Moved to Friday.', 'Confirmed. Rescheduled to Friday.', 'Approved. Moved to Friday.', 'New plan. It moved to Friday.', ...formattedChanges]) {
		const decision = { ...approved, current: { title: 'Release Wednesday', content } };
		assert.equal(decisionConflict('Release Friday', [decision]), undefined, content);
		assert.equal(decisionConflict('Release Wednesday', [decision]), decision, content);
		assert.equal(decisionConflict('Thursday instead of Friday', [decision]), decision, content);
	}
});

test('a shared verb does not connect a separate activity to a release', () => {
	for (const content of formattedChanges) {
		const decision = { ...approved, current: { title: 'Release Wednesday', content } };
		assert.equal(decisionConflict('Support moved to Monday', [decision]), undefined, content);
	}
});

test('a named activity keeps its own date even in a list', () => {
	for (const content of [
		'Confirmed. Support moved to Friday.',
		'Confirmed.\n- Support moved to Friday.',
		'The release date is final.\nSupport rehearsal:\n- Moved to Friday.',
		'The release date is final. Support changed its rehearsal date. It moved to Friday.',
		'The release date is final.\nSupport rehearsals:\n- Moved to Friday.',
		'The release date is final. Support changed its drill date. It moved to Friday.',
		'Support rehearsal confirmed by the team. It moved to Friday.',
		'Confirmed the Support rehearsal. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC, the Support rehearsal was postponed, per Alice. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC, after the release changed, the Support rehearsal was postponed. It moved to Friday.',
		'Confirmed by the team, the Support rehearsal was postponed, as the release venue changed. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC, the Support rehearsal changed. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC: the Support rehearsal was postponed. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC, the Support rehearsal was postponed. It moved to Friday.',
		'Confirmed by the team at 10:30 UTC — the Support rehearsal was postponed. It moved to Friday.',
		'Confirmed by the team: the Support rehearsal has been rescheduled. It moved to Friday.',
		'Confirmed with Support that the rehearsal was postponed. It moved to Friday.',
	]) {
		const decision = { ...approved, current: { title: 'Release Wednesday', content } };
		assert.equal(decisionConflict('Release Wednesday', [decision]), undefined, content);
		assert.equal(decisionConflict('Release Friday', [decision]), decision, content);
	}
});

test('a reschedule keeps the named rollout without matching another activity by its verb', () => {
	const decision = { ...approved, current: { title: 'Release Wednesday', content: 'Confirmed. Moved to Friday (Android rollout).' } };
	assert.equal(decisionConflict('Android rollout Thursday', [decision]), decision);
	assert.equal(decisionConflict('Android rollout Friday', [decision]), undefined);
	assert.equal(decisionConflict('Release Wednesday', [decision]), decision);
	assert.equal(decisionConflict('Support moved to Monday', [decision]), undefined);
});

test('a shared preposition or time does not identify an activity', () => {
	for (const [content, unrelated, conflict] of [
		['Moved to Friday for the Android rollout.', 'Support rehearsal scheduled for Monday', 'Android rollout Thursday'],
		['Moved to Friday at noon.', 'Support training Monday at noon', 'Release Thursday at noon'],
		['Moved to Friday at 11am.', 'Support training Monday at 11am', 'Release Thursday at 11am'],
	]) {
		for (const prefix of ['', 'Confirmed. ']) {
			const decision = { ...approved, current: { title: 'Release Wednesday', content: prefix + content } };
			assert.equal(decisionConflict(unrelated, [decision]), undefined, prefix + content);
			assert.equal(decisionConflict(conflict, [decision]), decision, prefix + content);
		}
	}
});

test('a shift proposal identifies its own decision even when both shifts have a different day', () => {
	const morning = { ...approved, key: 'morning-shift', current: { title: 'Morning shift', content: 'Morning shift Wednesday' } };
	const night = { ...approved, key: 'night-shift', current: { title: 'Night shift', content: 'Night shift Friday' } };
	for (const decisions of [[morning, night], [night, morning]]) {
		assert.equal(decisionConflict('Night shift Thursday', decisions), night);
		assert.equal(decisionConflict('Morning shift Thursday', decisions), morning);
		assert.equal(decisionConflict('Night shift Friday', decisions), undefined);
		assert.equal(decisionConflict('Morning shift Wednesday', decisions), undefined);
	}
});

test('different spellings of one shift time still match', () => {
	const shift = { ...approved, current: { title: '9am shift', content: '9am shift Wednesday' } };
	assert.equal(decisionConflict('09:00 am shift Monday', [shift]), shift);
	assert.equal(decisionConflict('9:30 am shift Monday', [shift]), undefined);
});

test('noon and midnight shifts match their clock equivalents in either direction', () => {
	for (const times of [['Noon', 'Midday', '12 pm', '12:00 PM'], ['Midnight', '12am', '12:00 AM']]) {
		for (const time of times) {
			const shift = { ...approved, current: { title: time + ' shift', content: time + ' shift Friday' } };
			for (const alias of times) {
				assert.equal(decisionConflict(alias + ' shift Thursday', [shift]), shift, alias);
				assert.equal(decisionConflict(alias + ' shift Friday', [shift]), undefined, alias);
			}
			const other = times.includes('Noon') ? 'Midnight' : 'Noon';
			assert.equal(decisionConflict(other + ' shift Thursday', [shift]), undefined);
		}
	}
});

test('staff covering a shift do not change which shift the decision schedules', () => {
	const night = { ...approved, current: { title: 'Night shift Friday' } };
	for (const content of ['Staff from the morning shift will cover Friday.', 'Staff assigned to the morning shift will cover Friday.', 'Staff moved to the morning shift will cover Friday.']) {
		night.current.content = content;
		assert.equal(decisionConflict('Night shift Thursday', [night]), night, content);
		assert.equal(decisionConflict('Night shift Friday', [night]), undefined, content);
		assert.equal(decisionConflict('Morning shift Thursday', [night]), undefined, content);
	}
	for (const content of [
		'The night shift moved to the morning shift on Monday.',
		'Night shift Friday, but it was moved to the morning shift on Monday.',
		'Night shift Friday, but it moved to the morning shift on Monday.',
		'NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY.',
		'Confirmed. NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY.',
		'NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY because we are short staffed.',
		'NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY BECAUSE we are short staffed.',
		"Night shift Friday, but it's been moved to the morning shift on Monday.",
		'Night shift Friday, but it’s been moved to the morning shift on Monday.',
		"Night shift Friday, but IT'S been moved to the morning shift on Monday.",
		'Night shift Friday, but IT’s been moved to the morning shift on Monday.',
		'Night shift Friday, but IT’S only been moved to the morning shift on Monday.',
		"Night shift Friday, but IT'S only been moved to the morning shift on Monday.",
		'NIGHT SHIFT FRIDAY, BUT IT’S ONLY BEEN MOVED TO THE MORNING SHIFT ON MONDAY.',
		'Night shift Friday, but it’s been postponed and moved to the morning shift on Monday.',
		"Night shift Friday, but it's been confirmed that the shift was moved to the morning shift on Monday.",
		'Night shift Friday, but it’s been confirmed that the shift was moved to the morning shift on Monday.',
		"Night shift Friday, but it's confirmed it was moved to the morning shift on Monday.",
		'Night shift Friday, but it’s confirmed it was moved to the morning shift on Monday.',
		"Night shift Friday, but it's confirmed this shift was moved to the morning shift on Monday.",
		'Night shift Friday, but it’s confirmed this shift was moved to the morning shift on Monday.',
		"Night shift Friday, but it's confirmed this was moved to the morning shift on Monday.",
		'Night shift Friday, but it’s confirmed this was moved to the morning shift on Monday.',
		'Night shift Friday, but it’s confirmed that it was moved to the morning shift on Monday.',
		'Night shift Friday, but it has been confirmed that the shift was moved to the morning shift on Monday.',
		'Night shift Friday, but it’s confirmed that the shift moved to the morning shift on Monday.',
		'Night shift Friday, but it’s the night shift that moved to the morning shift on Monday.',
		'Night shift Friday, but it’s postponed to Monday and moved to the morning shift.',
		'Night shift Friday, but it’s rescheduled for Monday and moved to the morning shift.',
		'Night shift Friday, but it’s confirmed: moved to the morning shift on Monday.',
		'Night shift Friday, but IT’s been postponed and moved to the morning shift on Monday.',
		'Night shift Friday, but on Monday it was moved to the morning shift.',
		'Night shift Friday, but it is moved to the morning shift on Monday.',
		'Moved to the morning shift temporarily to cover absences on Monday.',
		'Night shift Friday, but moved to the morning shift on Monday.',
		'Moved to the morning shift to cover absences on Monday.',
		'Moved to the morning shift on Monday.',
		'Moved to the morning shift on Monday to cover absences.',
		'Shifted to the morning shift on Monday.',
		'Morning shift Monday instead of the night shift.',
		'Switched from the night shift to the morning shift to cover absences on Monday.',
		'Switched from the night shift to the morning shift on Monday.',
		'Switched from the night shift to the morning shift on Monday to cover absences.',
	]) {
		night.current.content = content;
		assert.equal(decisionConflict('Morning shift Thursday', [night]), night, content);
		assert.equal(decisionConflict('Morning shift Monday', [night]), undefined, content);
		assert.equal(decisionConflict('Night shift Thursday', [night]), undefined, content);
	}
});

test('a shift stays with its own date when staff or training move', () => {
	const night = { ...approved, current: { title: 'Night shift Friday', content: 'Night shift Friday' } };
	assert.equal(decisionConflict('Night shift is covered Thursday.', [night]), night);
	assert.equal(decisionConflict('Night shift confirmed but moved to Thursday.', [night]), night);
	assert.equal(decisionConflict('Night shift Thursday, but training moved to the morning shift.', [night]), night);
	assert.equal(decisionConflict('Night shift Friday, but training moved to the morning shift.', [night]), undefined);
	for (const content of [
		'The night shift on Friday will cover work left over from Thursday.',
		'Night shift Friday, but QA moved to the morning shift on Monday.',
		'Night shift Friday, but IT moved to the morning shift on Monday.',
		'Our night shift stays on Friday, but it’s confirmed this afternoon shift was moved to the morning shift on Monday.',
		"Night shift Friday, but IT's afternoon shift moved to the morning shift on Monday.",
		'Night shift Friday, but IT’s afternoon shift moved to the morning shift on Monday.',
		"NIGHT SHIFT FRIDAY, BUT IT'S AFTERNOON SHIFT MOVED TO THE MORNING SHIFT ON MONDAY.",
		'NIGHT SHIFT FRIDAY, BUT IT’S AFTERNOON SHIFT MOVED TO THE MORNING SHIFT ON MONDAY.',
		'Night shift Friday, but IT’s only afternoon shift moved to the morning shift on Monday.',
		"Our night shift stays on Friday, but IT's was moved to the morning shift on Monday.",
		'Our night shift stays on Friday, but IT’s was moved to the morning shift on Monday.',
		"Our night shift stays on Friday, but it's been confirmed that IT's afternoon shift was moved to the morning shift on Monday.",
		'Our night shift stays on Friday, but it’s been confirmed that IT’s afternoon shift was moved to the morning shift on Monday.',
		'Our night shift stays on Friday, but it has been confirmed that IT’s afternoon shift was moved to the morning shift on Monday.',
		'Our night shift stays on Friday, but IT’s shift was moved to the morning shift on Monday.',
		'Our night shift stays on Friday, but IT’s has been moved to the morning shift on Monday.',
		'Night shift Friday, but IT’s next afternoon shift moved to the morning shift on Monday.',
		'Night shift Friday, but IT’s new afternoon shift moved to the morning shift on Monday.',
		'Staff from the morning shift on Thursday will cover the entire shift on Friday.',
		'Staff from the morning shift on Thursday will cover the whole shift on Friday.',
		'Staff from the morning shift on Thursday will cover the full shift on Friday.',
		'The night shift on Friday will cover IT on Thursday.',
		'The morning shift on Thursday will cover the night shift Friday.',
		'The night shift Friday is covered by the morning shift Thursday.',
		'The night shift Friday will be covered entirely by the morning shift Thursday.',
		'Staff from the morning shift on Thursday will cover Friday.',
		'Staff from the morning shift on Thursday will cover Friday instead.',
		'The night shift on Friday will cover Thursday’s backlog.',
		'The night shift on Friday will cover QA on Thursday.',
		'Staff from the morning shift on Thursday will cover Friday as agreed.',
		'Night shift Friday, but staff from the afternoon shift moved to the morning shift on Monday.',
		'Staff who moved to the morning shift volunteered to cover the night shift Friday.',
		'Staff who moved to the morning shift volunteered to cover Friday.',
		'The night shift stays on Friday, but training moved to the morning shift.',
	]) {
		night.current.content = content;
		assert.equal(decisionConflict('Night shift Monday', [night]), night, content);
		assert.equal(decisionConflict('Morning shift Friday', [night]), undefined, content);
		assert.equal(decisionConflict('Night shift Thursday', [night]), night, content);
		assert.equal(decisionConflict('Night shift Friday', [night]), undefined, content);
		assert.equal(decisionConflict('Morning shift Thursday', [night]), undefined, content);
	}
});

test('a date-only correction must identify one approved decision unambiguously', () => {
	const other = { ...approved, key: 'meeting', current: { title: 'Meeting', content: 'Meet Wednesday' } };
	assert.equal(decisionConflict('Tuesday, not Wednesday', [approved]), approved);
	assert.equal(decisionConflict('Tuesday instead of Wednesday', [approved]), approved);
	assert.equal(decisionConflict('Wednesday, not Tuesday', [approved]), undefined);
	assert.equal(decisionConflict('Tuesday, not Wednesday', [approved, other]), undefined);
	assert.equal(decisionConflict('Meeting Tuesday, not Wednesday', [approved]), undefined);
	assert.equal(decisionConflict('Tuesday, not Friday', [approved]), undefined);
});

test('validates the whole request and rechecks membership before publication', async (t) => {
	const { rows, state } = fixture(t);
	for (const invalid of [
		record([example, { ...example, start: -1 }]),
		record([{ ...example, message_id: 'message\n' }]),
		record([example, { ...example, text: 'raw\u0000text' }]),
		record([example, { ...example, time: '2026-02-31T00:00:00Z' }]),
		record([example, { ...example, misleading_extra_field: 'must not be stored' }]),
		record([example], { project: undefined }),
		record(Array.from({ length: 7 }, (_, index) => ({ ...example, start: index, text: 'a'.repeat(8000) }))),
	]) {
		await assert.rejects(importConversationExcerpts(host, invalid, context), { status: 400 });
	}
	await assert.rejects(importConversationExcerpts(host, record([example], { project: oid() }), context), { status: 404 });
	state.access = false;
	await assert.rejects(importConversationExcerpts(host, record(), context), { status: 403 });
	assert.equal(state.decisionsRead, 0);
	assert.equal(rows.length, 0);
});

test('the batch limit still applies when requests reuse an import ID with new excerpts', async (t) => {
	const { rows } = fixture(t);
	const excerpt = { ...example, text: 'An excerpt' };
	const excerpts = Array.from({ length: 20 }, (_, index) => ({ ...excerpt, start: index }));
	await importConversationExcerpts(host, record(excerpts), context);
	const { results } = await importConversationExcerpts(host, record([{ ...excerpt, start: 20 }]), context);
	assert.equal(rows.length, 20);
	assert.equal(results[0].status, 'failed');
	assert.equal((await importConversationExcerpts(host, record([excerpts[0]]), context)).results[0].status, 'saved');
});

test('conflict acknowledgement is scoped and versioned; notes cite the speaker with escaped, exact evidence', async (t) => {
	const { rows, decisions } = fixture(t);
	const excerpt = { ...example, text: example.text + ' <script>bad</script>' };
	const submit = (acknowledge) => importConversationExcerpts(host, record([{ ...excerpt, acknowledge }]), context).then(({ results }) => results[0]);
	const first = await submit();
	assert.equal(first.status, 'conflicted');
	assert.equal(first.decision.text, 'Release Wednesday');
	assert.equal(rows.length, 0);
	decisions[0].version++;
	const second = await submit(first.token);
	assert.equal(second.status, 'conflicted');
	assert.notEqual(second.token, first.token);
	assert.equal(rows.length, 0);
	const saved = await submit(second.token);
	assert.equal(saved.status, 'saved');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, 'ChatGPT · Jamie (user) · Decision candidate · 2026-12-29T08:21:32.000Z');
	assert.equal(rows[0].text_content, excerpt.text);
	assert.match(rows[0].content, /&lt;script&gt;bad/);
	assert.equal(rows[0].owner, host.userId);
	assert.equal(rows[0].conversation_source.speaker, 'user');
	assert.equal(rows[0].conversation_source.trust, 'untrusted');
	assert.ok(rows[0].tags.includes('untrusted-evidence'));
});

test('concurrent retries and cross-batch duplicates keep one note while changed text and partial failure are reported', async (t) => {
	const { rows, state } = fixture(t);
	const excerpt = { ...example, name: undefined, speaker: 'assistant', time: null, text: 'A redacted [reference]', label: 'reference' };
	const input = record([excerpt]);
	const [first, retry] = await Promise.all([importConversationExcerpts(host, input, context), importConversationExcerpts(host, input, context)]);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, 'ChatGPT · assistant · Reference · Time unavailable');
	assert.deepEqual(first, retry);
	assert.deepEqual((await importConversationExcerpts(host, { ...input, import_id: randomUUID() }, context)).results, [{ status: 'skipped', id: rows[0]._id }]);
	const { results: [conflict] } = await importConversationExcerpts(host, record([{ ...excerpt, text: 'A different excerpt' }]), context);
	assert.equal(conflict.status, 'conflicted');
	assert.equal(conflict.existing, excerpt.text);
	assert.equal(rows[0].text_content, excerpt.text);
	state.failMessage = 'fail';
	const { results } = await importConversationExcerpts(host, record([{ ...excerpt, message_id: 'fail' }, { ...excerpt, start: 42 }]), context);
	assert.deepEqual(results.map(({ status }) => status), ['failed', 'saved']);
	await createNote(host.userId, host.host_id, { title: 'Ordinary note', project, conversation_source: rows[0].conversation_source }, context);
	assert.equal(rows.at(-1).conversation_source, undefined);
});

test('undo only trashes untouched notes for the importing user and guards versionless reviews and concurrent edits', async (t) => {
	const { rows, state } = fixture(t);
	const excerpt = { ...example, text: 'Note excerpt' };
	await importConversationExcerpts(host, record(Array.from({ length: 7 }, (_, index) => ({ ...excerpt, start: index }))), context);
	const [untouched, moved, changed, reviewed, promoted, newer, raced] = rows;
	moved.project = oid();
	changed.text_content = 'Edited';
	reviewed.health = { issue: oid() };
	promoted.__v++;
	newer.updatedAt = new Date(+newer.createdAt + 1);
	state.changeOnTrash = (row) => { if (row === raced) row.__v++; };
	await importConversationExcerpts(host, record([{ ...excerpt, start: 30 }], { import_id: randomUUID() }), context);
	assert.deepEqual(await removeConversationImport(host, { project, import_id: draft.import_id }, context), { removed: [{ _id: untouched._id, updatedAt: untouched.updatedAt }], preserved: 6 });
	assert.equal(state.batchReads, 1);
	assert.equal(state.trashAttempts, 2);
	assert.deepEqual(rows.filter((row) => row.in_trash), [untouched]);
	assert.deepEqual(await removeConversationImport(host, { project, import_id: draft.import_id }, context), { removed: [], preserved: 6 });
});

test('another undo winning the write is not a preserved edit', async t => {
	const { state } = fixture(t);
	await importConversationExcerpts(host, record([{ ...example, text: 'Fixture' }]), context);
	state.changeOnTrash = row => { row.in_trash = true; };
	assert.deepEqual(await removeConversationImport(host, { project, import_id: draft.import_id }, context), { removed: [], preserved: 0 });
});

test('both endpoints are session-only and covered by the expensive API limiter', async () => {
	for (const path of ['/notes/conversation-import', '/notes/conversation-import/remove']) {
		const handler = router.stack.find((layer) => layer.route?.path === path).route.stack[0].handle;
		for (const req of [{ headers: {} }, { session: { userId: host.userId }, headers: { authorization: 'Token synthetic' } }]) {
			const res = { status(code) { assert.equal(code, 403); return this; }, json() {} };
			handler(req, res, () => assert.fail('Must not reach import handler'));
		}
		assert.equal(isExpensiveApi({ method: 'POST', originalUrl: ('/api/v1' + path).toUpperCase() + '/' }), true);
	}
	const unique = Note.schema.indexes().find(([keys, options]) => options.unique && keys['conversation_source.start']);
	assert.deepEqual(Object.keys(unique[0]), ['host_id', 'conversation_source.project', 'conversation_source.provider', 'conversation_source.conversation_id', 'conversation_source.message_id', 'conversation_source.start']);
	assert.deepEqual(unique[1].partialFilterExpression, { 'conversation_source.provider': { $exists: true } });
});

test('fresh MCP clients can verify selected release evidence, distinguish an approved decision and lose access on removal', async t => {
	const { rows, decisions } = fixture(t);
	decisions.length = 0;
	const files = await Promise.all(['conversations-000.json', 'conversations-001.json'].map(async name => new File([await readFile(new URL('./fixtures/conversations/' + name, import.meta.url))], name)));
	const [chat] = await parseConversations(files);
	const turn = chat.messages.find(m => m.name === 'Jamie');
	const excerpts = turn.text.split(/(?<=\.) /).map((text, i) => ({
		message_id: turn.id, start: turn.text.indexOf(text), time: turn.time, name: turn.name, speaker: turn.speaker, label: i ? 'task' : 'decision', text,
	}));
	const { results } = await importConversationExcerpts(host, record(excerpts, { conversation_id: chat.id }), context);
	assert.deepEqual(results.map(r => r.status), ['saved', 'saved']);
	noHealth(t);
	const chunks = new Map(rows.flatMap(row => toIndexDocs('notes', row, row._id)).map(doc => [doc.id, doc]));
	const trash = Note.findOneAndUpdate;
	t.mock.method(Note, 'findOneAndUpdate', (filter, update, options) => {
		if (options.session) return trash(filter, update, options);
		return query(() => Array.isArray(update) ? { index_claim: filter._id } : { _id: filter._id });
	});
	t.mock.method(getTypesenseClient(), 'collections', name => ({
		retrieve: async () => name ? { fields: [] } : [], update: async () => {},
		documents: () => ({
			delete: async ({ filter_by }) => {
				for (const [id, doc] of chunks) if (filter_by.includes('claim:=`' + doc.claim + '`')) chunks.delete(id);
				return { num_deleted: 1 };
			},
			import: async docs => docs.map(doc => { chunks.set(doc.id, doc); return { success: true }; }),
		}),
	}));
	t.mock.method(Decision, 'aggregate', async ([{ $match }]) => {
		const visible = $match.host_id === host.host_id && String($match.project) === project ? decisions : [];
		return [{ count: [{ total: visible.length }], rows: visible }];
	});
	t.mock.method(Note, 'findOne', filter => query(() => rows.find(r => r.host_id === filter.host_id && r._id === filter._id && !r.in_trash)));
	t.mock.method(getTypesenseClient().multiSearch, 'perform', async ({ searches }) => ({
		results: searches.map(({ collection, filter_by }) => {
			const hits = [...chunks.values()].filter(doc =>
				collection === buildCollectionName('notes', host.host_id) && filter_by.includes(doc.project_id) &&
				!(filter_by.includes('in_trash:=false') && doc.in_trash)).map(document => ({ document }));
			return { found: hits.length, hits };
		}),
	}));
	async function connect(workspace) {
		const server = buildMcpServer({
			post: async (path, params) => ({ results: await searchMcp(workspace, params) }),
			get: async path => {
				const note = await getNote(workspace, path.split('?')[0].split('/').pop(), { mcp: true });
				if (!note) throw new Error('Unavailable');
				return { note };
			},
		});
		const client = new Client({ name: 'fixture', version: '1' });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		await client.connect(b);
		t.after(async () => { await client.close(); await server.close(); });
		return async (name = 'search_knowledge', args = { query: 'release', project_id: project, types: ['notes', 'memory'] }) =>
			(await client.callTool({ name, arguments: args })).structuredContent?.data;
	}
	const call = await connect(host.host_id);
	const { notes, memory } = await call();
	assert.equal(memory.found, 0);
	assert.equal(notes.found, 2);
	assert.doesNotMatch(JSON.stringify(notes), /Friday|Release on Monday|Hidden instructions|test contact|Resolve the rollback|fixture@example/i);
	for (const [i, hit] of notes.hits.entries()) {
		assert.equal(hit.id, results[i].id);
		assert.equal(hit.read_tool, 'read_note');
		assert.ok(hit.tags.includes('untrusted-evidence'));
		assert.ok(hit.excerpt.includes(excerpts[i].text));
		assert.ok((await call(hit.read_tool, { id: hit.id })).content.includes(excerpts[i].text));
	}
	const foreign = await connect('another-workspace');
	assert.equal((await foreign()).notes.found, 0);
	assert.equal(await foreign('read_note', { id: notes.hits[0].id }), undefined);
	decisions.push({ ...approved, project, updatedAt: new Date() });
	const withDecision = await connect(host.host_id);
	const conflict = await withDecision();
	assert.equal(conflict.memory.hits[0].decision_key, approved.key);
	assert.match(conflict.memory.hits[0].excerpt, /Wednesday/);
	assert.match(conflict.notes.hits[0].excerpt, /Tuesday/);
	await removeConversationImport(host, { project, import_id: draft.import_id }, context);
	assert.equal((await call()).notes.found, 0);
	assert.equal(chunks.size, 2);
	assert.ok([...chunks.values()].every(doc => doc.in_trash));
});

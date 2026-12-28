import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { Project } from '../model/project.js';
import { TenantMember } from '../model/tenant_member.js';
import { Tenant } from '../modules/tenancy.js';
import { buildCollectionName, getTypesenseClient, listDocuments, quickSearch, runStreamientIndexer, searchAll, searchMcp } from '../modules/typesense.js';
import { parseConversations } from '../public/js/conversation_parser.js';
import { importConversationExcerpts, removeConversationImport } from '../services/conversation_import_service.js';
import { changeDecision, readDecision } from '../services/decision_service.js';
import { emptyTrash } from '../services/trash_service.js';
import { runTrashRetentionCleanup } from '../services/trash_retention_service.js';
import { getNote } from '../services/note_service.js';

const oid = () => String(new mongoose.Types.ObjectId());
const file = async name => new File([await readFile(new URL('./fixtures/conversations/' + name, import.meta.url))], name);

test('concurrent excerpt imports, scoped ranking and undo with stale Typesense chunks', { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: process.env.PLAYWRIGHT_MODULE ? 300000 : 120000 }, async t => {
	// Only opt in on disposable loopback servers. Never inherit a development target.
	const uri = new URL(process.env.MONGO_URI);
	assert.equal(uri.protocol, 'mongodb:');
	assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname));
	assert.ok(config.typesense.nodes.length && config.typesense.nodes.every(node => ['localhost', '127.0.0.1', '[::1]'].includes(node.host)));
	t.mock.property(config.socketIO, 'adapter', 'memory');
	t.mock.property(config.obsidian, 'enabled', false);
	const host_id = oid(), userId = oid(), dbName = 'conversation_test_' + host_id;
	await mongoose.connect(uri.href, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	const client = getTypesenseClient();
	t.after(async () => {
		try {
			for (const type of ['notes', 'memory', 'urls', 'pages', 'emails', 'vault_files']) {
				await client.collections(buildCollectionName(type, host_id)).delete().catch(err => { if (err.httpStatus !== 404) throw err; });
			}
		} finally {
			await mongoose.connection.dropDatabase();
			await mongoose.disconnect();
		}
	});
	const tenant = await Tenant.create({ host_id, owner: userId, name: 'Synthetic workspace' });
	const host = { host_id, tenantId: String(tenant._id), userId };
	await TenantMember.create({ user: userId, tenant: tenant._id, host_id });
	const project = String((await Project.create({ host_id, owner: userId, name: 'Release' }))._id);
	const ctx = { user_id: userId, channel: 'web', compact: true };
	const [chat] = await parseConversations(await Promise.all(['conversations-000.json', 'conversations-001.json'].map(file)));
	const turn = chat.messages.find(message => message.name === 'Jamie');
	const { speaker, name, time } = turn;
	const excerpts = turn.text.split(/(?<=\.) /).map((text, i) => ({ message_id: turn.id, start: turn.text.indexOf(text), speaker, name, time, text, label: i ? 'task' : 'decision' }));
	const batch = { project, import_id: randomUUID() };
	const input = { ...batch, provider: chat.provider, conversation_id: chat.id, excerpts };
	const receipts = await Promise.all(Array.from({ length: 12 }, () => importConversationExcerpts(host, input, ctx)));
	assert.deepEqual(receipts[0].results.map(row => row.status), ['saved', 'saved']);
	for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
	assert.equal(await Note.countDocuments({ host_id }), 2);
	const ids = receipts[0].results.map(row => row.id);
	const [session] = await parseConversations([await file('codex-session.jsonl')]);
	const ask = session.messages[0];
	const codexBatch = { project, import_id: randomUUID() };
	const codex = await importConversationExcerpts(host, {
		...codexBatch, provider: session.provider, conversation_id: session.id,
		excerpts: [{ message_id: ask.id, speaker: ask.speaker, time: ask.time, start: 0, text: ask.text, label: 'reference' }],
	}, ctx);
	const distractors = ['Publish the school newsletter next month.', 'Release marketing graphics are archived.', 'Schedule a meeting for the support rota.', 'Book a rehearsal space for the choir.', 'The next catalog review is Tuesday.', 'Database backups are complete.', 'Update the test suite for login.', 'A witness moved the calendar date on a form.'];
	await Note.create(distractors.map((text_content, i) => ({ host_id, owner: userId, project, title: 'Archive ' + i, text_content })));
	assert.equal(await runStreamientIndexer({ Note }), 11);
	const search = (query, mode = 'semantic') => searchMcp(host_id, { query, mode, project_id: project, types: ['notes', 'memory'] });
	const questions = ['Why did the date move and what remains?', 'Why did the release date move and what remains open?', 'Why did the date move and what remains open?'];
	for (const query of questions) {
		const { notes, memory } = await search(query);
		assert.equal(memory.found, 0);
		assert.ok(ids.every(id => notes.hits.some(hit => hit.document.id === id)), query);
	}
	await changeDecision(host_id, userId, project, 'release-day', { expected_version: 0, title: 'Release day', content: 'Release Wednesday' });
	for (const query of [...questions, 'release date', 'Why was the release moved to Tuesday?']) {
		const { notes, memory } = await search(query);
		assert.match(memory.hits[0].document.excerpt, /Wednesday/, query);
		assert.ok(notes.hits.some(hit => hit.document.id === ids[0]), query);
	}
	assert.equal((await search('release checklist', 'keyword')).notes.hits[0].document.id, codex.results[0].id);

	// Fail only the old-chunk deletion. The actual index remains readable after reconnect.
	const documents = client.collections(buildCollectionName('notes', host_id)).documents();
	const outage = t.mock.method(documents, 'delete', async () => { throw new Error('Synthetic index outage'); });
	const undo = () => removeConversationImport(host, batch, ctx);
	const results = await Promise.all(Array.from({ length: 4 }, undo));
	outage.mock.restore();
	assert.deepEqual(results.flatMap(result => result.removed.map(row => row._id)).sort(), [...ids].sort());
	assert.ok(results.every(result => result.preserved === 0));
	assert.deepEqual(await undo(), { removed: [], preserved: 0 });
	const raw = () => documents.search({ q: '*', query_by: 'title', filter_by: 'in_trash:=false', per_page: 20, include_fields: 'source_id' });
	// More pending sources than fit in a GET request must not hide live notes.
	const queued = await Note.insertMany(Array.from({ length: 310 }, () => ({ host_id, owner: userId, project, in_trash: true, is_indexed: false })));
	assert.equal((await listDocuments(host_id, 'notes', { strict: true })).found, 9);
	await Note.deleteMany({ host_id, _id: { $in: queued.map(note => note._id) } });
	assert.equal((await raw()).found, 11);
	assert.equal((await search('rollback', 'keyword')).notes.found, 0);
	assert.equal((await quickSearch(host_id, 'rollback', { types: ['notes'], projectId: project })).notes.found, 0);
	const active = await searchAll(host_id, questions[0], { types: ['notes'], projectId: project, perPage: 20, strict: true });
	assert.equal(active.notes.found, 9);
	for (const id of ids) {
		assert.equal(await getNote(host_id, id, { mcp: true }), null);
		assert.ok(!active.notes.hits.some(hit => hit.document.id === id));
	}
	assert.equal(await runStreamientIndexer({ Note }), 2);
	assert.equal((await raw()).found, 9);
	assert.equal((await search('rollback', 'keyword')).notes.found, 0);

	// A purge transfers responsibility for hiding old chunks to the cleanup receipt.
	const offline = t.mock.method(documents, 'delete', async () => { throw new Error('Synthetic index outage'); });
	await removeConversationImport(host, codexBatch, ctx);
	offline.mock.restore();
	const codexId = codex.results[0].id;
	const receipt = { host_id, type: 'notes', source_id: codexId };
	const checklist = async () => (await search('checklist', 'keyword')).notes.found;
	assert.equal(await checklist(), 0);
	await assert.rejects(emptyTrash(host_id, { bulkRemoveDocuments: async () => { throw new Error('Pending purge'); } }), /Pending purge/);
	assert.equal(await Note.exists({ host_id, _id: codexId }), null);
	assert.ok(await TrashCleanup.exists(receipt));
	assert.equal((await raw()).found, 9);
	assert.equal(await checklist(), 0);
	assert.equal((await quickSearch(host_id, 'checklist', { types: ['notes'], projectId: project })).notes.found, 0);
	assert.equal((await listDocuments(host_id, 'notes', { strict: true })).found, 8);
	assert.deepEqual((await runTrashRetentionCleanup()).errors, []);
	assert.equal(await TrashCleanup.exists(receipt), null);
	assert.equal((await raw()).found, 8);
	assert.equal(await checklist(), 0);

	const friday = ['Release Wednesday', 'Release Friday', 'Thursday instead of Friday'];
	const wednesday = ['Release Friday', 'Release Wednesday', 'Friday instead of Wednesday'];
	const night = ['Night shift Thursday', 'Night shift Friday', 'Night shift Monday'];
	const morning = ['Morning shift Thursday', 'Morning shift Monday', 'Morning shift Friday'];
	const schedules = [
		{ name: 'rehearsal', content: 'The release date is final. Support rehearses Monday.', proposals: ['Release Monday', 'Release Wednesday', 'Release Monday instead of Wednesday'] },
		{ name: 'support-heading', content: 'The release date is final.\nSupport rehearsal:\n- Moved to Friday.', proposals: wednesday },
		{ name: 'support-pronoun', content: 'The release date is final. Support changed its rehearsal date. It moved to Friday.', proposals: wednesday },
		{ name: 'attribution-colon', content: 'Confirmed by the team: the Support rehearsal has been rescheduled. It moved to Friday.', proposals: wednesday },
		{ name: 'attribution-clause', content: 'Confirmed with Support that the rehearsal was postponed. It moved to Friday.', proposals: wednesday },
		{ name: 'night-shift', title: 'Night shift', content: 'Night shift Friday', proposals: night },
		{ name: 'android', content: 'Confirmed. Moved to Friday (Android rollout).', proposals: ['Android rollout Thursday', 'Android rollout Friday', 'Release Wednesday'] },
		{ name: 'postponed', content: 'Confirmed by the team: it was postponed. It moved to Friday.', proposals: friday },
		{ name: 'postponed-with', content: 'Confirmed with Support that it has been postponed. It moved to Friday.', proposals: friday },
		{ name: 'timestamp', content: 'Confirmed by the team at 10:30 UTC. Moved to Friday.', proposals: friday },
		...['Midday', '12 pm', '12:00 PM'].map(time => ({ name: 'noon-' + time.replace(' ', ''), title: 'Noon shift', content: 'Noon shift Friday', proposals: [time + ' shift Thursday', time + ' shift Friday', 'Noon shift Thursday'] })),
		{ name: 'midnight', title: 'Midnight shift', content: 'Midnight shift Friday', proposals: ['12am shift Thursday', '12am shift Friday', 'Midnight shift Thursday'] },
		{ name: 'coverage', title: 'Night shift Friday', content: 'Staff from the morning shift will cover Friday.', proposals: night },
		{ name: 'timestamp-comma', content: 'Confirmed by the team at 10:30 UTC, the Support rehearsal was postponed. It moved to Friday.', proposals: wednesday },
		{ name: 'timestamp-dash', content: 'Confirmed by the team at 10:30 UTC — the Support rehearsal was postponed. It moved to Friday.', proposals: wednesday },
		{ name: 'shift-move', title: 'Night shift Friday', content: 'Moved to the morning shift on Monday to cover absences.', proposals: morning },
		{ name: 'timestamp-names', content: 'Confirmed by the team at 10:30 UTC, with Alice and Bob. Moved to Friday.', proposals: friday },
		{ name: 'staff-move', title: 'Night shift Friday', content: 'Staff moved to the morning shift will cover Friday.', proposals: night },
		{ name: 'timed-approvals', content: 'Confirmed by Alice at 10:30 UTC, Bob at 11:00 UTC, and Carol at noon. Moved to Friday.', proposals: friday },
		{ name: 'email-confirmation', content: 'Confirmed by the team at 10:30 UTC, via email. Moved to Friday.', proposals: friday },
		{ name: 'volunteers', title: 'Night shift Friday', content: 'Staff who moved to the morning shift volunteered to cover the night shift Friday.', proposals: night },
		{ name: 'training-decision', title: 'Night shift Friday', content: 'The night shift stays on Friday, but training moved to the morning shift.', proposals: night },
		{ name: 'training-excerpt', title: 'Night shift Friday', content: 'Night shift Friday', proposals: ['Night shift Thursday, but training moved to the morning shift.', 'Night shift Friday', 'Night shift Monday'] },
		{ name: 'rehearsal-credit', content: 'Confirmed by the team at 10:30 UTC, the Support rehearsal was postponed, per Alice. It moved to Friday.', proposals: wednesday },
		{ name: 'passive-move', title: 'Night shift Friday', content: 'Night shift Friday, but it was moved to the morning shift on Monday.', proposals: morning },
		{ name: 'contracted-move', title: 'Night shift Friday', content: "Night shift Friday, but it's been moved to the morning shift on Monday.", proposals: morning },
		{ name: 'curly-move', title: 'Night shift Friday', content: 'Night shift Friday, but it’s been moved to the morning shift on Monday.', proposals: morning },
		{ name: 'emphasized-move', title: 'Night shift Friday', content: "Night shift Friday, but IT'S been moved to the morning shift on Monday.", proposals: morning },
		{ name: 'modified-contraction', title: 'Night shift Friday', content: 'Night shift Friday, but IT’S only been moved to the morning shift on Monday.', proposals: morning },
		{ name: 'confirmed-shift', title: 'Night shift Friday', content: "Night shift Friday, but it's been confirmed that the shift was moved to the morning shift on Monday.", proposals: morning },
		{ name: 'confirmed-shift-curly', title: 'Night shift Friday', content: 'Night shift Friday, but it’s been confirmed that the shift was moved to the morning shift on Monday.', proposals: morning },
		{ name: 'confirmed-without-that', title: 'Night shift Friday', content: "Night shift Friday, but it's confirmed it was moved to the morning shift on Monday.", proposals: morning },
		{ name: 'confirmed-without-that-curly', title: 'Night shift Friday', content: 'Night shift Friday, but it’s confirmed it was moved to the morning shift on Monday.', proposals: morning },
		{ name: 'confirmed-this-shift', title: 'Night shift Friday', content: "Night shift Friday, but it's confirmed this shift was moved to the morning shift on Monday.", proposals: morning },
		{ name: 'confirmed-this-shift-curly', title: 'Night shift Friday', content: 'Night shift Friday, but it’s confirmed this shift was moved to the morning shift on Monday.', proposals: morning },
		{ name: 'confirmed-this', title: 'Night shift Friday', content: "Night shift Friday, but it's confirmed this was moved to the morning shift on Monday.", proposals: morning },
		{ name: 'confirmed-this-curly', title: 'Night shift Friday', content: 'Night shift Friday, but it’s confirmed this was moved to the morning shift on Monday.', proposals: morning },
		{ name: 'confirmed-other-shift', title: 'Night shift Friday', content: 'Our night shift stays on Friday, but it’s confirmed this afternoon shift was moved to the morning shift on Monday.', proposals: night },
		{ name: 'confirmed-it-team', title: 'Night shift Friday', content: "Our night shift stays on Friday, but it's been confirmed that IT's afternoon shift was moved to the morning shift on Monday.", proposals: night },
		{ name: 'confirmed-it-team-curly', title: 'Night shift Friday', content: 'Our night shift stays on Friday, but it’s been confirmed that IT’s afternoon shift was moved to the morning shift on Monday.', proposals: night },
		{ name: 'postponed-move', title: 'Night shift Friday', content: 'Night shift Friday, but it’s postponed to Monday and moved to the morning shift.', proposals: morning },
		{ name: 'rescheduled-move', title: 'Night shift Friday', content: 'Night shift Friday, but it’s rescheduled for Monday and moved to the morning shift.', proposals: morning },
		{ name: 'postponed-shift', title: 'Night shift Friday', content: 'Night shift Friday, but it’s been postponed and moved to the morning shift on Monday.', proposals: morning },
		{ name: 'uppercase-move', title: 'Night shift Friday', content: 'Confirmed. NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY.', proposals: morning },
		{ name: 'uppercase-move-reason', title: 'Night shift Friday', content: 'NIGHT SHIFT FRIDAY, BUT IT MOVED TO THE MORNING SHIFT ON MONDAY because we are short staffed.', proposals: morning },
		{ name: 'it-possessive', title: 'Night shift Friday', content: "Night shift Friday, but IT's afternoon shift moved to the morning shift on Monday.", proposals: night },
		{ name: 'it-curly-possessive', title: 'Night shift Friday', content: 'Night shift Friday, but IT’s afternoon shift moved to the morning shift on Monday.', proposals: night },
		{ name: 'uppercase-possessive', title: 'Night shift Friday', content: "NIGHT SHIFT FRIDAY, BUT IT'S AFTERNOON SHIFT MOVED TO THE MORNING SHIFT ON MONDAY.", proposals: night },
		{ name: 'modified-possessive', title: 'Night shift Friday', content: 'Night shift Friday, but IT’s only afternoon shift moved to the morning shift on Monday.', proposals: night },
		{ name: 'implicit-it-shift', title: 'Night shift Friday', content: "Our night shift stays on Friday, but IT's was moved to the morning shift on Monday.", proposals: night },
		{ name: 'implicit-it-shift-curly', title: 'Night shift Friday', content: 'Our night shift stays on Friday, but IT’s was moved to the morning shift on Monday.', proposals: night },
		{ name: 'entire-shift', title: 'Night shift Friday', content: 'Staff from the morning shift on Thursday will cover the entire shift on Friday.', proposals: night },
		{ name: 'it-team-move', title: 'Night shift Friday', content: 'Night shift Friday, but IT moved to the morning shift on Monday.', proposals: ['Night shift Thursday', 'Morning shift Thursday', 'Night shift Monday'] },
		{ name: 'dated-cover', title: 'Night shift Friday', content: 'The morning shift on Thursday will cover the night shift Friday.', proposals: night },
		{ name: 'temporary-move', title: 'Night shift Friday', content: 'Moved to the morning shift temporarily to cover absences on Monday.', proposals: morning },
		{ name: 'from-shift-cover', title: 'Night shift Friday', content: 'Switched from the night shift to the morning shift to cover absences on Monday.', proposals: morning },
		{ name: 'other-staff', title: 'Night shift Friday', content: 'Night shift Friday, but staff from the afternoon shift moved to the morning shift on Monday.', proposals: night },
		{ name: 'passive-cover', title: 'Night shift Friday', content: 'The night shift Friday will be covered entirely by the morning shift Thursday.', proposals: night },
		{ name: 'shift-backlog', title: 'Night shift Friday', content: 'The night shift on Friday will cover work left over from Thursday.', proposals: night },
		{ name: 'qa-cover', title: 'Night shift Friday', content: 'The night shift on Friday will cover QA on Thursday.', proposals: night },
		{ name: 'qa-move', title: 'Night shift Friday', content: 'Night shift Friday, but QA moved to the morning shift on Monday.', proposals: ['Night shift Thursday', 'Morning shift Thursday', 'Night shift Monday'] },
		{ name: 'venue-change', content: 'Confirmed by the team at 10:30 UTC, after the venue changed, the release was postponed. It moved to Friday.', proposals: friday },
		{ name: 'dated-reassignment', title: 'Night shift Friday', content: 'Night shift Friday, but on Monday it was moved to the morning shift.', proposals: morning },
		{ name: 'coverage-qualifier', title: 'Night shift Friday', content: 'Staff from the morning shift on Thursday will cover Friday instead.', proposals: night },
		{ name: 'background-release', content: 'Confirmed by the team, the Support rehearsal was postponed, as the release venue changed. It moved to Friday.', proposals: wednesday },
		{ name: 'team-confirmation', content: 'Confirmed by the team. Moved to Friday.', proposals: friday },
		{ name: 'schedule-update', content: 'Schedule update:\n- Moved to Friday.', proposals: friday },
		{ name: 'final-decision', content: 'Final decision. It moved to Friday.', proposals: friday },
		{ name: 'connector', content: 'Moved to Friday for the Android rollout.', proposals: ['Android rollout Thursday', 'Support rehearsal scheduled for Monday', 'Release Wednesday'] },
		{ name: 'time', content: 'Moved to Friday at noon.', proposals: ['Release Thursday at noon', 'Support training Monday at noon', 'Release Wednesday'] },
		{ name: 'plain', content: 'Confirmed. Moved to Friday.', proposals: friday },
		{ name: 'bullet', content: 'Confirmed.\n- Moved to Friday.', proposals: friday },
		{ name: 'pronoun', content: 'Confirmed. It moved to Friday.', proposals: friday },
	];
	for (const scenario of schedules) {
		const { name, title = 'Release Wednesday', content, proposals } = scenario;
		const key = name === 'night-shift' ? name : 'release-day';
		const destination = name === 'rehearsal' ? project : String((await Project.create({ host_id, owner: userId, name }))._id);
		scenario.project = destination;
		if (name === 'night-shift') await changeDecision(host_id, userId, destination, 'morning-shift', { expected_version: 0, title: 'Morning shift', content: 'Morning shift Wednesday' });
		const decision = await changeDecision(host_id, userId, destination, key, { expected_version: destination === project ? 1 : 0, title, content });
		await t.test(name + ' saves and indexes only ' + proposals[1], async () => {
			const excerpts = proposals.map((text, i) => ({ message_id: 'proposal-' + i, start: 0, speaker, time, text, label: 'decision' }));
			const { results } = await importConversationExcerpts(host, { ...input, project: destination, import_id: randomUUID(), conversation_id: name, excerpts }, ctx);
			assert.deepEqual(results.map(row => row.status), ['conflicted', 'saved', 'conflicted']);
			for (const i of [0, 2]) assert.equal(results[i].decision.id, decision.id);
			assert.deepEqual(await Note.distinct('text_content', { host_id, project: destination, 'conversation_source.conversation_id': name }), [proposals[1]]);
			await runStreamientIndexer({ Note });
			const indexed = await documents.search({ q: '*', query_by: 'title', filter_by: 'in_trash:=false && tags:=conversation-decision && project_id:=' + destination, include_fields: 'source_id,text_content' });
			assert.deepEqual(indexed.hits.map(hit => hit.document), [{ source_id: results[1].id, text_content: proposals[1] }]);
			assert.deepEqual(await readDecision(host_id, destination, key), { ...decision, current: decision.current.toObject?.() ?? decision.current });
		});
	}

	if (process.env.PLAYWRIGHT_MODULE) {
		const { checkImportDialog } = await import('./conversation-import.playwright.js');
		await t.test('desktop and mobile verify release conflicts, scoped retries, undo and pagination', browserTest => checkImportDialog(browserTest, host, project, ctx, documents, schedules));
	}
});

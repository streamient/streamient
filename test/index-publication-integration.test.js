import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import mongoose from '../model/mongoose.js';
import config from '../config.js';
import { Memory } from '../model/memory.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { Tenant } from '../modules/tenancy.js';
import { buildCollectionName, bulkIndexDocuments, getTypesenseClient, reindexHost, searchMcp } from '../modules/typesense.js';

const integration = { skip: process.env.STREAMIENT_AUDIT_INTEGRATION !== '1', timeout: 60000 };

async function isolatedIndex(t) {
	assert.ok(process.env.MONGO_URI);
	const dbName = `streamient_index_claim_test_${crypto.randomUUID().replaceAll('-', '')}`;
	const hostId = crypto.randomBytes(12).toString('hex');
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	assert.equal(mongoose.connection.db.databaseName, dbName);
	const client = getTypesenseClient();
	t.after(async () => {
		try {
			for (const type of ['notes', 'memory', 'urls', 'pages', 'emails', 'vault_files']) {
				try { await client.collections(buildCollectionName(type, hostId)).delete(); } catch (err) { if (err.httpStatus !== 404) throw err; }
			}
		} finally {
			await mongoose.connection.dropDatabase();
			await mongoose.disconnect();
		}
	});
	await Promise.all([Note.init(), Project.init(), Tenant.init()]);
	const owner = new mongoose.Types.ObjectId();
	await Tenant.create({ host_id: hostId, name: 'Isolated index test', owner });
	const project = await Project.create({ host_id: hostId, name: 'Index', owner });
	return { hostId, client, owner, project };
}

test('real Mongo and Typesense preserve a fresh publication after a delayed stale import', integration, async (t) => {
	const { hostId, client, owner, project } = await isolatedIndex(t);
	const old = await Note.create({ host_id: hostId, project: project._id, owner, title: 'Old A', text_content: 'Old content. '.repeat(600) });
	// Existing installations can publish before the scheduler patches their schema.
	await client.collections().create({ name: buildCollectionName('notes', hostId), fields: [{ name: 'title', type: 'string' }] });
	const documents = client.collections(buildCollectionName('notes', hostId)).documents();
	const search = async () => (await documents.search({ q: '*', query_by: 'title', filter_by: `source_id:=\`${old._id}\``, exclude_fields: 'embedding', per_page: 250 })).hits.map((hit) => hit.document);
	const originalImport = documents.import;
	let started, release;
	const waiting = new Promise((resolve) => { started = resolve; });
	const gate = new Promise((resolve) => { release = resolve; });
	let first = true;
	documents.import = async function (...args) { if (first) { first = false; started(); await gate; } return originalImport.apply(this, args); };
	let stale;
	try {
		stale = bulkIndexDocuments(hostId, 'notes', [old.toObject()]);
		await Promise.race([waiting, stale.then(() => { throw new Error('Publication ended before the import gate'); })]);
		const fresh = await Note.findOneAndUpdate({ _id: old._id, host_id: hostId }, { $set: { title: 'Fresh B', text_content: 'Fresh content. '.repeat(600), updatedAt: new Date(Date.now() + 1000), is_indexed: false } }, { returnDocument: 'after', timestamps: false }).lean();
		assert.equal((await bulkIndexDocuments(hostId, 'notes', [fresh]))[0].success, true);
		release();
		assert.equal((await stale)[0].success, false);
		const stored = await Note.findOneAndUpdate({ _id: old._id }, { $inc: { __v: 0 } }, { returnDocument: 'after', timestamps: false }).lean();
		const hits = await search();
		assert.equal(stored.is_indexed, true);
		assert.ok(hits.length > 1);
		assert.ok(hits.every((doc) => doc.claim === stored.index_claim && doc.title === 'Fresh B' && doc.id.startsWith(`${old._id}_${stored.index_claim}`)));

		// Recreate a legacy-only fixture to exercise exact-ID migration on the real server.
		await documents.delete({ filter_by: `source_id:=\`${old._id}\`` });
		const legacy = { ...hits[0], id: String(old._id), chunk_index: 0, chunk_count: 1 };
		delete legacy.claim;
		await originalImport.call(documents, [legacy], { action: 'upsert' });
		await Note.updateOne({ _id: old._id }, { $set: { index_claim: null, is_indexed: false } }, { timestamps: false });
		assert.equal((await bulkIndexDocuments(hostId, 'notes', [fresh]))[0].success, true);
		assert.ok((await search()).every((doc) => doc.claim && doc.id !== String(old._id)));

		// A previous publication lost its cleanup, then the source was permanently deleted.
		const current = await search();
		assert.ok(current.length > 0);
		await originalImport.call(documents, [hits[0]], { action: 'upsert' });
		assert.equal((await search()).length, current.length + 1);
		await reindexHost(hostId, { Note });
		assert.deepEqual((await search()).map(doc => doc.id).sort(), current.map(doc => doc.id).sort());
		await Note.deleteOne({ _id: old._id });
		await reindexHost(hostId, { Note });
		assert.deepEqual(await search(), []);
	} finally {
		release();
		if (stale) await stale.catch(() => {});
		documents.import = originalImport;
	}
});

test('real MCP search groups chunks before semantic, keyword, tag-only and budget pagination', integration, async (t) => {
	const { hostId, owner, project } = await isolatedIndex(t);
	const base = { host_id: hostId, owner, project: project._id, tags: ['api', 'stable'] };
	const notes = await Note.create([
		{ ...base, title: 'Release process', text_content: 'Deploy the server. '.repeat(450) + 'zebracode' },
		{ ...base, title: 'Second process', text_content: 'Deploy the app next.' },
		{ ...base, title: 'Trashed', text_content: 'Deploy', in_trash: true },
		{ ...base, title: 'Wrong tag', text_content: 'Deploy', tags: ['api', 'unstable'] },
		{ ...base, title: 'Wrong project', text_content: 'Deploy', project: new mongoose.Types.ObjectId() },
	]);
	const memory = await Memory.create({ ...base, title: 'Release decisions', content: 'Deploy only after testing.' });
	const imported = await bulkIndexDocuments(hostId, 'notes', notes.map((note) => note.toObject()));
	assert.ok(imported.every((result) => result.success));
	assert.ok((await bulkIndexDocuments(hostId, 'memory', [memory.toObject()]))[0].success);
	const filters = { project_id: String(project._id), tags: base.tags, types: ['notes', 'memory'] };
	const expected = notes.slice(0, 2).map((note) => String(note._id)).sort();
	for (const query of ['Deploy', '']) {
		const ids = [];
		for (const page of [1, 2]) {
			const { notes } = await searchMcp(hostId, { ...filters, query, page, per_page: 1 });
			assert.equal(notes.found, 2);
			assert.equal(notes.has_more, page === 1);
			assert.ok(notes.hits[0].document.excerpt);
			ids.push(notes.hits[0].document.id);
		}
		assert.deepEqual(ids.sort(), expected);
	}
	const result = await searchMcp(hostId, { ...filters, mode: 'keyword', query: 'zebracode' }, { type: 'notes' });
	assert.equal(result.found, 1);
	assert.match(result.hits[0].document.excerpt, /zebracode/);
	const seen = [];
	for (const page of [1, 2, 3]) {
		const results = await searchMcp(hostId, { ...filters, page, query: 'Deploy', max_results: 1 });
		const hits = Object.values(results).flatMap((group) => group.hits);
		assert.equal(hits.length, 1);
		seen.push(hits[0].document.id);
	}
	assert.deepEqual(seen.sort(), [...expected, String(memory._id)].sort());
});

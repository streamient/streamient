import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import axios from 'axios';
import config from '../config.js';
import mongoose from '../model/mongoose.js';
import { AuditLog } from '../model/audit_log.js';
import { Project } from '../model/project.js';
import { Url } from '../model/url.js';
import { accountWork } from '../modules/tenancy.js';
import { getCache } from '../modules/cache.js';
import { saveUrl } from '../services/url_service.js';

test('concurrent URL saves publish one active normalized URL per project', { skip: process.env.STREAMIENT_FENCE_INTEGRATION !== '1', timeout: 60000 }, async (t) => {
	assert.ok(process.env.MONGO_URI, 'MONGO_URI is required for fence integration');
	const { adapter } = config.socketIO;
	config.socketIO.adapter = 'memory';
	t.after(() => { config.socketIO.adapter = adapter; });
	t.mock.method(getCache(), 'invalidateScope', async () => {});
	const dbName = `streamient_url_save_test_${randomUUID().replaceAll('-', '')}`;
	await mongoose.connect(process.env.MONGO_URI, { ...config.mongoOptions, dbName });
	t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
	await Promise.all([Project.init(), Url.init()]);

	t.mock.method(accountWork, 'acquire', async () => async () => {});
	const audit = t.mock.method(AuditLog, 'create', async () => ({}));
	const waitForExtract = Promise.withResolvers();
	let extractionCount = 0;
	t.mock.method(axios, 'get', async () => {
		if (++extractionCount === 2) waitForExtract.resolve();
		await waitForExtract.promise;
		return { data: '<title>Saved URL</title><main>Text</main>' };
	});

	const owner = new mongoose.Types.ObjectId();
	const host = 'url-save-race';
	const project = await Project.create({ name: 'Active', host_id: host, owner });
	const [first, second] = await Promise.all([
		saveUrl(owner, host, { project: project._id, url: 'https://example.com/path/?b=2&a=1' }),
		saveUrl(owner, host, { project: project._id, url: 'https://example.com/path?a=1&b=2#fragment' }),
	]);
	assert.equal(String(first._id), String(second._id));
	assert.equal(Number(Boolean(first.$locals.wasDuplicate)) + Number(Boolean(second.$locals.wasDuplicate)), 1);
	assert.equal(await Url.countDocuments({ host_id: host, project: project._id }), 1);
	assert.equal(extractionCount, 2);
	assert.equal(audit.mock.callCount(), 1);
});

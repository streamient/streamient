import assert from 'node:assert/strict';
import test from 'node:test';
import api from '../routes/api.js';
import { GraphLink } from '../model/graph_link.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { Url } from '../model/url.js';
import { updateProject } from '../services/project_service.js';
import { createLink } from '../services/graph_service.js';

const host = 'mcp-project-graph-api';
const id = '507f1f77bcf86cd799439011';

async function request(path, query) {
	const handler = api.stack.find(({ route }) => route?.path === path && route.methods.get).route.stack.at(-1).handle;
	const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; } };
	await handler({ host_id: host, params: { id, itemId: id }, query }, res);
	return res;
}

test('MCP project queries select only public fields of active projects', async (t) => {
	const activeProject = { _id: id, name: 'Default', color: '#112233', is_default: true };
	let exists = true;
	const projection = {
		select(fields) {
			assert.equal(fields, '_id name color is_default');
			return this;
		},
		lean: async () => exists ? activeProject : null,
	};
	t.mock.method(Project, 'find', (filter) => {
		assert.deepEqual(filter, { host_id: host, is_active: true });
		return {
			sort(order) {
				assert.deepEqual(order, { is_default: -1, name: 1 });
				return { ...projection, lean: async () => [activeProject] };
			},
		};
	});
	t.mock.method(Project, 'findOne', (filter) => {
		assert.deepEqual(filter, { _id: id, host_id: host, is_active: true });
		return projection;
	});
	assert.deepEqual((await request('/projects', { mcp: 'true' })).body, { projects: [activeProject] });
	assert.deepEqual((await request('/projects/:id', { mcp: 'true' })).body, { project: activeProject });
	exists = false;
	assert.equal((await request('/projects/:id', { mcp: 'true' })).statusCode, 404);
});

test('MCP link pagination bounds the MongoDB query and detects more results', async (t) => {
	const links = [{ _id: 'link-3' }, { _id: 'link-2' }, { _id: 'link-1' }];
	const calls = [];
	const find = t.mock.method(GraphLink, 'find', (filter) => {
		assert.deepEqual(filter, { host_id: host, $or: [{ source_id: id }, { target_id: id }] });
		return {
			sort(order) { calls.push(order); return this; },
			skip(count) { calls.push(count); return this; },
			limit(count) { calls.push(count); return this; },
			lean: async () => links,
		};
	});
	assert.deepEqual((await request('/links/:itemId', {})).body, { links });
	assert.deepEqual((await request('/links/:itemId', { mcp: 'true' })).body, { links, page: 1, limit: 50, has_more: false });
	assert.deepEqual((await request('/links/:itemId', { mcp: 'true', page: '2', limit: '2' })).body, { links: links.slice(0, 2), page: 2, limit: 2, has_more: true });
	assert.deepEqual(calls, [{ createdAt: -1, _id: -1 }, 0, 51, { createdAt: -1, _id: -1 }, 2, 3]);
	assert.equal((await request('/links/:itemId', { mcp: 'true', limit: '101' })).statusCode, 400);
	assert.equal((await request('/links/:itemId', { mcp: 'true', page: '0' })).statusCode, 400);
	assert.equal(find.mock.callCount(), 3);
	links[0].label = 'x'.repeat(1000);
	const [first] = (await request('/links/:itemId', { mcp: 'true' })).body.links;
	assert.equal(first.label.length, 400);
	assert.equal(first.metadata_truncated, true);
	assert.equal(links[0].label.length, 1000);
});

test('MCP cannot edit inactive projects', async t => {
	t.mock.method(Project, 'findOneAndUpdate', async filter => {
		assert.deepEqual(filter, { _id: id, host_id: host, is_active: true });
		return null;
	});
	assert.equal(await updateProject(host, id, { name: 'Edited' }, { channel: 'mcp' }), null);
});

test('link creation rejects either trashed endpoint', async (t) => {
	let trashedType = 'notes';
	const session = {};
	t.mock.method(GraphLink.db, 'transaction', fn => fn(session));
	const endpoints = { notes: id, urls: '507f1f77bcf86cd799439022' };
	for (const [type, Model] of [['notes', Note], ['urls', Url]]) {
		t.mock.method(Model, 'updateOne', (filter, update, options) => {
			assert.deepEqual(update, { $inc: { __v: 1 } });
			assert.equal(options.session, session);
			assert.equal(options.timestamps, false);
			assert.deepEqual(filter, { _id: endpoints[type], host_id: host, in_trash: { $ne: true } });
			return { matchedCount: type === trashedType ? 0 : 1 };
		});
	}
	const write = t.mock.method(GraphLink, 'create', async () => ({}));
	const link = { source_id: endpoints.notes, source_type: 'notes', target_id: endpoints.urls, target_type: 'urls' };
	await assert.rejects(createLink(id, host, link), { message: 'Source item not found' });
	trashedType = 'urls';
	await assert.rejects(createLink(id, host, link), { message: 'Target item not found' });
	assert.equal(write.mock.callCount(), 0);
});

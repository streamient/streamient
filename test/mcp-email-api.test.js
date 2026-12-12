import assert from 'node:assert/strict';
import test from 'node:test';
import api from '../routes/api.js';
import { Email } from '../model/email.js';

const id = '507f1f77bcf86cd799439011';
const project = '507f1f77bcf86cd799439012';
const host_id = 'mcp-email-api';
const handler = api.stack.find(({ route }) => route?.path === '/emails/:id' && route.methods.get).route.stack.at(-1).handle;

async function readEmail(query) {
	const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
	await handler({ host_id, params: { id }, query: { mcp: 'true', ...query } }, res);
	return res;
}

test('attachment-only email reads validate the flags and project only the window and IDs', async (t) => {
	const aggregate = t.mock.method(Email, 'aggregate', async ([{ $match }, { $project }]) => {
		assert.equal(String($match._id), id);
		assert.equal($match.host_id, host_id);
		assert.deepEqual($match.in_trash, { $ne: true });
		const source = { $ifNull: ['$attachment_text_content', ''] };
		assert.deepEqual($project, { _id: 1, project: 1, attachment_text: { text_content: { $substrCP: [source, 1, 1] }, total_chars: { $strLenCP: source } } });
		return [{ _id: id, project, attachment_text: { text_content: '🎉', total_chars: 3 } }];
	});
	for (const query of [
		{ attachment_only: 'true' },
		{ attachment_only: 'true', include_attachment_text: 'false' },
		{ attachment_only: 'yes', include_attachment_text: 'true' },
	]) {
		const invalid = await readEmail(query);
		assert.equal(invalid.statusCode, 400);
		assert.equal(invalid.body.code, 'invalid_attachment_window');
	}
	assert.equal(aggregate.mock.callCount(), 0);
	const result = await readEmail({ attachment_only: 'true', include_attachment_text: 'true', attachment_offset: '1', attachment_limit: '1' });
	assert.equal(result.statusCode, 200);
	assert.deepEqual(result.body, { email: { _id: id, project, attachment_text: { text: '🎉', offset: 1, total_chars: 3, has_more: true, next_offset: 2 } } });
});

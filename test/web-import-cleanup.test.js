import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { Readable } from 'node:stream';
import formidable from 'formidable';
import { detectFileType } from '../modules/file_detect.js';
import { extractText } from '../services/import_service.js';

test('note upload accepts one document, rejects empty and legacy content, and removes all temporary files', async (t) => {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'note-upload-'));
	t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
	const source = fs.readFileSync(new URL('../routes/api.js', import.meta.url), 'utf8');
	let handler;
	const created = [];
	runInNewContext(source.slice(source.indexOf("router.post('/notes/import'"), source.indexOf('// ---- Audit Logs ----')), {
		router: { post(_path, fn) { handler = fn; } }, IMPORT_DIR: dir, MAX_FILE_SIZE: 1024 * 50,
		formidable, crypto, fs, path, extractText, detectFileType, auditCtx: () => ({}), log: { error() {}, warn() {} },
		projectService: { requireActiveProject: async () => {} },
		noteService: { createNote: async (_user, _host, data) => ({ _id: created.push(data) }) },
	});
	const upload = async (parts, expected) => {
		const form = new FormData();
		form.append('project', 'p');
		for (const [name, data] of parts) form.append(name, new Blob([data]), 'note.txt');
		const payload = new Response(form);
		const bytes = Buffer.from(await payload.arrayBuffer());
		const req = Readable.from([bytes]);
		req.headers = { 'content-length': String(bytes.length), 'content-type': payload.headers.get('content-type') };
		let status = 200, message;
		await handler(req, { status(value) { status = value; return this; }, type() { return this; }, send(value) { message = value; } });
		assert.equal(status, expected, message);
		assert.deepEqual(await fs.promises.readdir(dir), []);
		return message;
	};
	await upload([['file', 'first'], ['file', 'second']], 400);
	await upload([['file', 'first'], ['other', '']], 400);
	await upload([['file', '']], 400);
	await upload([['file', '  \n\t']], 415);
	const legacy = Buffer.alloc(4100);
	Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(legacy);
	assert.match(await upload([['file', legacy]], 415), /DOCX/);
	await assert.rejects(extractText('', 'application/msword', 'old.doc'), /DOCX/);
	await upload([['file', 'hello']], 200);
	assert.deepEqual(created.map(item => item.text_content), ['hello']);
});

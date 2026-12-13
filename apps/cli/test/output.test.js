import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { OutputWriter } from '../lib/output.js';

class CaptureStream {
	constructor() {
		this.value = '';
	}

	write(chunk) {
		this.value += chunk;
	}
}

describe('Streamient CLI output', () => {
	it('renders compact and pretty JSON', () => {
		const compact = new CaptureStream();
		new OutputWriter({ stdout: compact }).write({ ok: true });
		assert.equal(compact.value, '{"ok":true}\n');
		const pretty = new CaptureStream();
		new OutputWriter({ stdout: pretty }).write({ ok: true }, { pretty: true });
		assert.equal(pretty.value, '{\n  "ok": true\n}\n');
	});

	it('renders nested search results as one row per hit with collection and pagination', () => {
		const data = {
			notes: { hits: [{ id: 'note-1', title: 'First note' }, { id: 'note-2', title: 'Second note', excerpt: 'Matching passage' }], page: 2, found: 11, has_more: true },
			memory: [{ id: 'memory-1', title: 'Legacy memory' }],
			emails: { hits: [{ id: 'mail-1', subject: 'An email' }], page: 1, found: 1, has_more: false },
			urls: { hits: [], page: 1, found: 0, has_more: false },
			next_cursor: 'x'.repeat(100),
		};
		const stdout = new CaptureStream();
		new OutputWriter({ stdout }).write(data, { table: true, tool: 'search_knowledge' });
		const [table, pagination] = stdout.value.trimEnd().split('\n\n');
		assert.equal(table.split('\n').length, 6);
		assert.match(table, /^collection\s+id/);
		assert.match(table, /notes\s+note-1\s+First note/);
		assert.match(table, /notes\s+note-2\s+Second note\s+Matching passage/);
		assert.match(table, /memory\s+memory-1\s+Legacy memory/);
		assert.match(table, /emails\s+mail-1\s+An email/);
		assert.match(pagination, /notes\s+page: 2\s+found: 11\s+has_more: true/);
		assert.match(pagination, /urls\s+page: 1\s+found: 0\s+has_more: false/);
		assert.ok(pagination.endsWith(`next_cursor: ${data.next_cursor}`));

		const json = new CaptureStream();
		new OutputWriter({ stdout: json }).write(data, { tool: 'search_knowledge' });
		assert.deepEqual(JSON.parse(json.value), data);
	});

	it('renders single-collection search hits and empty-page metadata', () => {
		const stdout = new CaptureStream();
		const writer = new OutputWriter({ stdout });
		writer.write({ hits: [{ id: 'memory-1', title: 'A memory' }], page: 1, has_more: false }, { table: true, tool: 'recall_memory' });
		assert.match(stdout.value, /memory\s+memory-1\s+A memory/);
		stdout.value = '';
		writer.write({ hits: [], page: 3, found: 0, has_more: false }, { table: true, tool: 'search_notes' });
		assert.match(stdout.value, /\(no results\)\n\nnotes\s+page: 3\s+found: 0\s+has_more: false/);
	});

	it('renders arrays as tables', () => {
		const stdout = new CaptureStream();
		new OutputWriter({ stdout }).write([{ id: '1', subject: 'First' }, { id: '2', subject: 'Second' }], { table: true });
		assert.match(stdout.value, /id\s+subject/);
		assert.match(stdout.value, /1\s+First/);
		assert.match(stdout.value, /2\s+Second/);
	});
});


import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function runBoundedExtraction(filePath) {
	const moduleUrl = new URL('../services/import_service.js', import.meta.url).href;
	const script = `import { extractText } from ${JSON.stringify(moduleUrl)}; const result = await extractText(process.argv[1], 'text/plain', 'sparse.txt'); console.log('STREAMIENT_RESULT=' + JSON.stringify({ text: result.text.length, html: result.html.length, truncated: result.truncated }));`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ['--max-old-space-size=128', '--input-type=module', '-e', script, filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (data) => { stdout += data; });
		child.stderr.on('data', (data) => { stderr += data; });
		child.on('error', reject);
		child.on('close', (code) => {
			if (code !== 0) return reject(new Error(stderr || `Extractor exited ${code}`));
			const marker = stdout.split('\n').find((line) => line.startsWith('STREAMIENT_RESULT='));
			return marker ? resolve(JSON.parse(marker.slice('STREAMIENT_RESULT='.length))) : reject(new Error(`Extractor result missing: ${stdout}`));
		});
	});
}

describe('bounded multi-gigabyte import extraction', () => {
	it('processes a 3 GiB sparse text fixture under a 128 MiB heap', async () => {
		const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-mobile-import-'));
		const fixture = path.join(directory, 'sparse.txt');
		try {
			await writeFile(fixture, 'Streamient mobile bounded extraction\n');
			await truncate(fixture, 3 * 1024 * 1024 * 1024);
			const result = await runBoundedExtraction(fixture);
			assert.equal(result.truncated, true);
			assert.ok(result.text <= 1_500_100);
			assert.ok(result.html <= 1_500_200);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('rejects unsupported binary extraction without reading file content', async () => {
		const { extractText } = await import('../services/import_service.js');
		await assert.rejects(extractText('/path/does/not/need/to/exist', 'image/png', 'image.png'), /binary and cannot be imported/);
	});

	it('classifies unknown binary headers as unsupported instead of plain text', async () => {
		const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-mobile-detect-'));
		const fixture = path.join(directory, 'unknown.bin');
		try {
			await writeFile(fixture, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
			const { detectFileType } = await import('../modules/file_detect.js');
			assert.equal((await detectFileType(fixture)).mimeType, 'application/octet-stream');
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

it('Word extraction cancellation settles only after its isolated worker exits', async () => {
	const { extractText } = await import('../services/import_service.js');
	const controller = new AbortController();
	const extraction = extractText('/no-such-word-file.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'file.docx', { signal: controller.signal });
	controller.abort(new Error('Extraction cancelled'));
	await assert.rejects(extraction, /Extraction cancelled/);
});

it('large Word previews preserve balanced formatting and warn when cut inside an entity', async () => {
	const { extractText } = await import('../services/import_service.js');
	const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-word-import-'));
	const fixture = path.join(directory, 'large.docx');
	try {
		const output = createWriteStream(fixture);
		const archive = new ZipArchive();
		archive.pipe(output);
		const prefix = 'x'.repeat(1_500_000 - '<p><strong>'.length - 2);
		archive.append('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', { name: '[Content_Types].xml' });
		archive.append(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${prefix}&amp;truncated tail</w:t></w:r></w:p></w:body></w:document>`, { name: 'word/document.xml' });
		await Promise.all([archive.finalize(), finished(output)]);
		const result = await extractText(fixture, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'large.docx');
		const warning = '[Imported content truncated after bounded extraction.]';
		assert.equal(result.truncated, true);
		assert.equal(result.html === `<p><strong>${prefix}</strong></p><p>${warning}</p>`, true);
		assert.equal(result.text === `${prefix}\n\n${warning}`, true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});


it('plain text preserves angle brackets and escapes them in HTML', async (t) => {
	const { extractText } = await import('../services/import_service.js');
	const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-text-import-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const fixture = path.join(directory, 'sample.txt');
	const content = 'List<T> & <stdio.h>\nSender <sender@example.com>\n<em>literal markup</em>';
	await writeFile(fixture, content);
	assert.deepEqual(await extractText(fixture, 'text/plain', 'sample.txt'), {
		text: content,
		html: '<p>List&lt;T&gt; &amp; &lt;stdio.h&gt;<br>Sender &lt;sender@example.com&gt;<br>&lt;em&gt;literal markup&lt;/em&gt;</p>',
		truncated: false,
	});
});

it('PDF extraction requires a clean exit and preserves cancellation and the output limit', async (t) => {
	const { extractText } = await import('../services/import_service.js');
	const directory = await mkdtemp(path.join(os.tmpdir(), 'streamient-pdf-import-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const originalPath = process.env.PATH;
	process.env.PATH = directory + path.delimiter + originalPath;
	t.after(() => { process.env.PATH = originalPath; });

	// Simulate Poppler emitting pages before discovering an error or being killed.
	await writeFile(path.join(directory, 'pdftotext'), `#!${process.execPath}
const mode = process.argv[3];
const text = mode === 'empty.pdf' ? '  \\f' : 'PDF <value> & <script>literal</script>';
process.stdout.write(mode === 'large.pdf' ? text + 'x'.repeat(1_500_000) : text, () => {
	if (mode === 'invalid.pdf') process.exitCode = 1;
	if (mode === 'killed.pdf') process.kill(process.pid, 'SIGKILL');
});
`, { mode: 0o755 });

	const extract = (file, options) => extractText(file, 'application/pdf', file, options);
	assert.deepEqual(await extract('empty.pdf'), { text: '', html: '', truncated: false });
	assert.deepEqual(await extract('good.pdf'), {
		text: 'PDF <value> & <script>literal</script>',
		html: '<p>PDF &lt;value&gt; &amp; &lt;script&gt;literal&lt;/script&gt;</p>',
		truncated: false,
	});
	await assert.rejects(extract('invalid.pdf'), /PDF extraction failed with exit code 1/);
	await assert.rejects(extract('killed.pdf'), /PDF extraction terminated by SIGKILL/);
	const large = await extract('large.pdf');
	assert.equal(large.truncated, true);
	assert.equal(large.text.indexOf('\n\n[Imported content truncated'), 1_500_000);
	assert.match(large.html, /<p>\[Imported content truncated after bounded extraction\.\]<\/p>$/);
	const controller = new AbortController();
	const pending = extract('good.pdf', { signal: controller.signal });
	const cancelled = new Error('PDF import cancelled');
	controller.abort(cancelled);
	await assert.rejects(pending, (error) => error === cancelled);
});

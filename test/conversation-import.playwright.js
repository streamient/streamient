// Optional browser portion of conversation-import-integration.test.js. No requests leave the fixture.
import assert from 'node:assert/strict';
import pug from 'pug';
import { Note } from '../model/note.js';
import { importConversationExcerpts, removeConversationImport } from '../services/conversation_import_service.js';
import { quickSearch, runStreamientIndexer } from '../modules/typesense.js';
import { emptyTrash } from '../services/trash_service.js';
import { runTrashRetentionCleanup } from '../services/trash_retention_service.js';

export async function checkImportDialog(t, host, project, ctx, documents, schedules) {
	const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
	const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking', '--no-first-run'] });
	try {
		for (const width of [1280, 390]) {
			const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
			page.setDefaultTimeout(5000);
			const html = pug.renderFile('views/ajax/conversation_import.pug', { active_tenant: { name: 'Fixture' }, user: { name: 'Tester' }, projects: schedules.map(({ project, name }) => ({ _id: project, name })) });
			const files = {
				'/dialog.js': 'public/js/conversation_import.js',
				'/conversation_parser.js': 'public/js/conversation_parser.js',
				'/tabler.js': 'node_modules/@tabler/core/dist/js/tabler.esm.min.js',
			};
			const errors = [], requests = [], prompts = [], saved = [];
			page.on('pageerror', error => errors.push(error.message));
			const marker = 'standup' + width;
			await page.route('**/*', async route => {
				const url = new URL(route.request().url());
				if (url.origin !== 'http://127.0.0.1') return route.abort();
				if (url.pathname === '/') return route.fulfill({ body: html, contentType: 'text/html' });
				if (url.pathname === '/search') return route.fulfill({ json: await quickSearch(host.host_id, marker, { types: ['notes'], projectId: project }) });
				if (files[url.pathname]) return route.fulfill({ path: files[url.pathname] });
				return route.abort();
			});
			await page.exposeFunction('confirmAction', (_, message) => { prompts.push(message); return true; });
			await page.exposeFunction('api', async (method, path, body) => {
				assert.equal(method, 'POST');
				if (path === '/notes/conversation-import/remove') return removeConversationImport(host, body, ctx);
				assert.equal(path, '/notes/conversation-import');
				requests.push(body);
				const receipt = await importConversationExcerpts(host, body, ctx);
				saved.push(receipt.results[0].id);
				if (requests.length <= 2) throw new Error('Response lost after commit');
				return receipt;
			});
			await page.goto('http://127.0.0.1/');
			await page.addStyleTag({ path: 'node_modules/@tabler/core/dist/css/tabler.min.css' });
			const open = (destination = project) => page.evaluate(async id => {
				window.currentProjectId = id;
				window.ensureBootstrapModal = async () => (await import('/tabler.js')).Modal;
				const { openImport } = await import('/dialog.js');
				await openImport({ update() {}, remove() {} }, document.body);
			}, destination);
			await open();
			const chats = Array.from({ length: 101 }, (_, i) => ({
				id: 'chat-' + width + '-' + i, title: 'Standup', create_time: 1700000000 + i * 86400,
				mapping: {
					turn: { parent: null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Release Wednesday instead of Tuesday. ' + marker] } } },
					proposal: { parent: 'turn', message: { author: { role: 'user' }, content: { content_type: 'text', parts: [width === 390 ? 'Tuesday, not Wednesday.' : 'Release Tuesday instead of Wednesday.'] } } },
				},
			}));
			const rows = page.locator('#ci-chats button');
			const more = page.locator('#ci-more-chats');
			for (const count of [99, 100, 101]) {
				await page.locator('#ci-files').setInputFiles({ name: 'conversations.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(chats.slice(0, count))) });
				await page.locator('#ci-status').getByText('of ' + count + ' conversations').waitFor();
				assert.equal(await rows.count(), Math.min(100, count));
				assert.equal(await more.isVisible(), count > 100);
			}
			await more.click();
			assert.equal(await rows.count(), 101);
			assert.equal(await more.isVisible(), false);
			await page.locator('#ci-search').fill('missing');
			assert.equal(await rows.count(), 0);
			await page.locator('#ci-search').fill('Standup');
			assert.equal(await rows.count(), 100);
			assert.equal(requests.length, 0);
			const click = name => page.getByRole('button', { name, exact: true }).click();
			const save = async index => {
				await rows.nth(index).click();
				const add = page.getByRole('button', { name: 'Add excerpt' });
				await add.first().click();
				await add.last().click();
				await click('Review excerpts (2)');
				await click('Save source notes');
				await page.getByText(/Some notes may have been saved/).waitFor();
			};
			await save(0);
			await click('Back');
			await click('Conversations');
			assert.match(prompts[0], /may have been saved/);
			await more.click();
			await save(100);
			await click('Save source notes');
			await page.locator('#ci-receipt').waitFor();
			assert.deepEqual(requests.map(r => r.conversation_id), [chats[0].id, chats[100].id, chats[100].id]);
			assert.notEqual(requests[0].import_id, requests[1].import_id);
			assert.equal(requests[1].import_id, requests[2].import_id);
			await page.getByText(/Current decision: Release Wednesday/).waitFor();
			await click('Save as evidence only');
			await page.locator('#ci-counts').getByText(/2 saved/).waitFor();
			assert.equal(requests[3].import_id, requests[2].import_id);
			await runStreamientIndexer({ Note });
			const matches = () => page.evaluate(async () => {
				const result = await fetch('/search').then(response => response.json());
				return result.notes.hits.map(hit => hit.document.id).sort();
			});
			assert.deepEqual(await matches(), [saved[0], saved[1]].sort());
			const outage = t.mock.method(documents, 'delete', async () => { throw new Error('Deferred index deletion'); });
			await click('Remove this import');
			await page.getByText('2 removed · 0 preserved').waitFor();
			outage.mock.restore();
			await assert.rejects(emptyTrash(host.host_id, { bulkRemoveDocuments: async () => { throw new Error('Pending purge'); } }), /Pending purge/);
			assert.deepEqual(await matches(), [saved[0]]);
			assert.deepEqual((await runTrashRetentionCleanup()).errors, []);
			const active = await Note.distinct('conversation_source.conversation_id', { host_id: host.host_id, project, in_trash: false, 'conversation_source.import_id': { $in: requests.map(r => r.import_id) } });
			assert.deepEqual(active, [chats[0].id]);
			for (const { project: destination, name, title = 'Release Wednesday', proposals, content } of schedules) {
				await click('Done');
				await page.locator('.conversation-import').waitFor({ state: 'detached' });

				await open(destination);
				const mapping = Object.fromEntries(proposals.map((text, i) => ['day-' + i, {
					parent: i ? 'day-' + (i - 1) : null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: [text] } },
				}]));
				const chat = { id: 'dates-' + width, title: 'Release schedule', mapping };
				await page.locator('#ci-files').setInputFiles({ name: 'conversations.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([chat])) });
				await rows.first().click();
				const add = page.getByRole('button', { name: 'Add excerpt' });
				for (let i = 0; i < proposals.length; i++) await add.nth(i).click();
				await click('Review excerpts (3)');
				await click('Save source notes');
				await page.locator('#ci-receipt').waitFor();
				const results = page.locator('#ci-results > div');
				assert.deepEqual(await results.locator('.ci-quote').allTextContents(), proposals);
				assert.deepEqual((await results.locator('.fw-bold').allTextContents()).map(label => label.split(' · ')[0]), ['conflicted', 'saved', 'conflicted']);
				for (const i of [0, 2]) {
					assert.ok((await results.nth(i).textContent()).includes('Current decision: ' + title + ' — ' + content));
					assert.ok(await results.nth(i).getByText('Save as evidence only').isVisible());
				}
				assert.ok(await results.nth(1).getByText('Open source note').isVisible());
				if (name === 'night-shift') {
					await results.first().getByText('Save as evidence only').click();
					await page.locator('#ci-counts').getByText(/2 saved/).waitFor();
					assert.ok(await results.first().getByText('Open source note').isVisible());
					assert.ok((await results.nth(2).textContent()).includes('Current decision: Night shift — Night shift Friday'));
					assert.deepEqual((await Note.distinct('text_content', { host_id: host.host_id, project: destination, 'conversation_source.conversation_id': chat.id })).sort(), [proposals[1], proposals[0]]);
				}
			}
			assert.deepEqual(errors, []);
			await page.close();
		}
	} finally {
		await browser.close();
	}
}

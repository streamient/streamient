// Run against an authenticated development app with playwright-cli run-code --filename test/search-results.playwright.js.
// Creates and removes only uniquely named regression fixtures.
async (page) => {
	if (!/^https?:\/\/[^/]+\.lan(?:\/|$)/.test(page.url())) throw new Error('This regression creates fixtures; use a development .lan host.');
	const origin = page.url().match(/^https?:\/\/[^/]+/)[0];
	const headers = { 'X-CSRF-Token': await page.locator('meta[name="csrf-token"]').getAttribute('content'), Origin: origin };
	const stamp = Date.now();
	const tag = 'search-regression-' + stamp;
	const projects = [];
	const records = [];
	const memories = [];
	const failures = [];
	let mutation = false;
	const forbidden = [];
	const onRequest = (request) => {
		if (mutation && (/\/ajax\/section\//.test(request.url()) || /\/api\/v1\/search\/results(?:\?|$)/.test(request.url()) || request.isNavigationRequest())) forbidden.push(request.url());
	};
	page.on('request', onRequest);
	const call = async (method, path, data) => {
		const request = () => page.request.fetch(origin + '/api/v1' + path, { method, data, headers, ignoreHTTPSErrors: true });
		let response = await request();
		const delay = Number(response.headers()['retry-after']);
		if (response.status() === 429 && delay > 0 && delay <= 60) {
			await page.waitForTimeout(delay * 1000 + 250);
			response = await request();
		}
		if (method === 'DELETE' && response.status() === 404) return {};
		if (!response.ok()) throw new Error(method + ' ' + path + ': ' + response.status() + ' ' + (await response.text()).slice(0, 200));
		return response.json();
	};
	try {
		for (const name of ['Source', 'Destination']) projects.push((await call('POST', '/projects', { name: 'Search regression ' + stamp + ' ' + name })).project._id);
		for (let index = 0; index < 14; index++) {
			const note = (await call('POST', '/notes', { title: 'Search regression ' + stamp + ' record ' + index, text_content: 'typerelay mention', tags: index === 12 ? ['unrelated'] : [tag, 'api'], project: index === 13 ? projects[1] : projects[0] })).note;
			records.push(note._id);
		}
		memories.push((await call('POST', '/memories', { title: 'Excluded memory ' + stamp, content: 'Matching tag, excluded type', tags: [tag], project: projects[0] })).memory._id);
		const filters = { query: '', tags: [tag], types: ['notes'], project_id: projects[0] };
		const response = await call('POST', '/chat', { query: 'type:note tag:' + tag, project_id: projects[0] });
		if (response.search_filters?.project_id !== projects[0] || response.results.some((item) => !item.tags.includes(tag) || item.project_id !== projects[0])) throw new Error('AI scope or tags incorrect');
		if (response.search_filters.types.join(',') !== 'notes') throw new Error('AI lost normalized types');
		await page.evaluate((project) => setActiveProject(project), projects[0]);
		await page.locator('#chat-input').fill('type:note tag:' + tag);
		await page.locator('#chat-send').click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '12 matching records');
		if (await page.locator('#search-project').inputValue() !== projects[0]) throw new Error('AI UI lost the selected project');
		if (await page.locator('#search-page h1').count()) throw new Error('Search page heading should be removed');
		if (await page.locator('#search-clear').isVisible()) throw new Error('Clear selection shown with no selection');
		await page.locator('#st-global-search-trigger').click();
		if (await page.locator('#st-search-view-all').isVisible()) throw new Error('View all results shown before results exist');
		if (!(await page.locator('#st-search-results .st-search-examples').isVisible())) throw new Error('Tag examples missing from empty search');
		await page.locator('#st-search-input').fill('type:note tag:' + tag);
		const paletteResults = page.waitForResponse((response) => response.url().endsWith('/api/v1/search/results'));
		await page.locator('#st-search-view-all').click();
		await paletteResults;
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '12 matching records');
		await page.waitForFunction(() => document.querySelector('#search-types')?.tomselect?.getValue().join(',') === 'notes');
		await page.reload();
		await page.waitForFunction(() => document.querySelector('#search-types')?.tomselect?.getValue().join(',') === 'notes');
		await page.locator('#search-query').fill('type:memory');
		await page.locator('#search-submit').click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '13 matching records');
		await page.evaluate(() => document.querySelector('#search-types').tomselect.setValue(['notes']));
		await page.locator('#search-submit').click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '12 matching records');
		if (await page.locator('.search-result').count() !== 10) throw new Error('First page should contain 10 records');
		await page.locator('.search-select').first().check();
		await page.locator('.search-select').nth(4).click({ modifiers: ['Shift'] });
		if (await page.locator('#search-selected').textContent() !== '5 selected') throw new Error('Shift-click failed to select a range');
		await page.locator('.search-select').nth(1).click({ modifiers: ['Shift'] });
		if (await page.locator('#search-selected').textContent() !== '1 selected') throw new Error('Reverse Shift-click failed to deselect a range');
		if (!(await page.locator('#search-clear').isVisible())) throw new Error('Clear selection missing after selecting records');
		await page.getByRole('button', { name: 'Next', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-page-number')?.textContent === 'Page 2 of 2');
		if (await page.locator('#search-selected').textContent() !== '1 selected') throw new Error('Selection lost across pagination');
		await page.getByRole('checkbox', { name: 'Select all', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-selected')?.textContent === '12 selected');
		mutation = true;
		await page.getByRole('button', { name: 'Add tags', exact: true }).click();
		await page.getByLabel('Tags, one per line', { exact: true }).fill('bulk-regression');
		await page.getByRole('button', { name: 'Apply', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-action-status')?.textContent === '12 updated; 0 failed.');
		await page.waitForFunction(() => !document.querySelector('#search-tags-modal')?.classList.contains('show'));
		if (await page.locator('#search-page-number').textContent() !== 'Page 2 of 2') throw new Error('Mutation changed pagination');
		if (await page.locator('.search-result').count() !== 2) throw new Error('Mutation replaced surrounding page');
		mutation = false;
		const afterTag = await call('POST', '/search/selection', filters);
		if (afterTag.items.length !== 12) throw new Error('All-matching action missed unloaded records');
		for (const id of records.slice(0, 12)) {
			const note = (await call('GET', '/notes/' + id)).note;
			if (!note.tags.includes('bulk-regression') || !note.tags.includes(tag) || !note.tags.includes('api')) throw new Error('Tag action lost or missed tags');
		}
		await page.getByRole('checkbox', { name: 'Select all', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-selected')?.textContent === '12 selected');
		await page.evaluate(() => window.__kkSocket?.disconnect());
		mutation = true;
		await page.locator('[data-search-action="move"]').click();
		await page.locator('#batch-project-select').selectOption(projects[1]);
		await page.locator('#batch-project-form').getByRole('button', { name: 'Move', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '0 matching records');
		await page.waitForFunction(() => !document.querySelector('#batchProjectModal')?.classList.contains('show'));
		await page.waitForFunction(([source, destination]) => document.querySelector('[data-id="' + source + '"] .section-count')?.textContent === '1' && document.querySelector('[data-id="' + destination + '"] .section-count')?.textContent === '13', projects);
		await page.evaluate((id) => {
			for (let i = 0; i < 3; i++) window.dispatchEvent(new CustomEvent('note:updated', { detail: { _id: id, updatedAt: '2000-01-01' } }));
		}, records[0]);
		if (await page.locator('.search-result').count()) throw new Error('Moved records reappeared');
		mutation = false;
		const destination = await call('POST', '/search/results', { ...filters, project_id: projects[1] });
		if (destination.total !== 13) throw new Error('Bulk move did not include all matching records');
		if ((await call('GET', '/notes/' + records[12])).note.project !== projects[0]) throw new Error('Text-only match was incorrectly moved');
		await page.locator('#search-project').selectOption(projects[1]);
		await page.locator('#search-submit').click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '13 matching records');
		await page.getByRole('checkbox', { name: 'Select all', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-selected')?.textContent === '13 selected');
		mutation = true;
		await page.getByRole('button', { name: 'Remove tags', exact: true }).click();
		await page.getByLabel('Tags, one per line', { exact: true }).fill(tag);
		await page.getByRole('button', { name: 'Apply', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '0 matching records');
		await page.waitForFunction(() => !document.querySelector('#search-tags-modal')?.classList.contains('show'));
		mutation = false;
		await page.evaluate(() => document.querySelector('#search-tags').tomselect.clear());
		await page.locator('#search-submit').click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '13 matching records');
		await page.locator('.search-select').first().check();
		mutation = true;
		await page.locator('[data-search-action="trash"]').click();
		await page.getByRole('button', { name: 'Yes, do it', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('#search-total')?.textContent === '12 matching records');
		if (forbidden.length) throw new Error('Mutation reloaded search/page: ' + forbidden.join(', '));
		return { passed: ['exact AI scope in REST and chat UI', 'search modal View all results', 'type syntax and picker', 'filters survive refresh', 'extra tags', 'all-page selection', 'bulk tag/move/remove/trash', 'immediate row updates and counts without sockets', 'stale socket events', 'no page/section reloads'], forbiddenReloads: forbidden.length };
	} catch (error) {
		failures.push(error.message);
	} finally {
		mutation = false;
		page.off('request', onRequest);
		// Leave Search before cleanup so live events cannot trigger a request per fixture.
		await page.goto(origin + '/dashboard').catch(error => failures.push(error.message));
		const items = [];
		for (const [type, ids] of [['notes', records], ['memories', memories]]) {
			if (!ids.length) continue;
			try {
				const expected_updated_at = {};
				for (const id of ids) {
					const response = await call('GET', '/' + type + '/' + id);
					const item = response[type === 'notes' ? 'note' : 'memory'];
					if (!item.in_trash) expected_updated_at[id] = item.updatedAt;
					else items.push({ type, id, trashed_at: item.trashed_at, updatedAt: item.updatedAt });
				}
				const active = Object.keys(expected_updated_at);
				if (active.length) await call('POST', '/batch/delete', { type, ids: active, expected_updated_at, visible_ids: [] });
				for (const id of active) {
					const response = await call('GET', '/' + type + '/' + id);
					const item = response[type === 'notes' ? 'note' : 'memory'];
					items.push({ type, id, trashed_at: item.trashed_at, updatedAt: item.updatedAt });
				}
			} catch (error) { failures.push(error.message); }
		}
		if (items.length) {
			try {
				const cleanup = await call('POST', '/trash/batch/delete', { items });
				if (cleanup.deleted !== items.length) failures.push('Incomplete fixture cleanup: ' + cleanup.deleted + ' of ' + items.length);
			} catch (error) { failures.push(error.message); }
		}
		for (const id of projects) {
			try { await call('DELETE', '/projects/' + id); } catch (error) { failures.push(error.message); }
		}
		if (failures.length) throw new Error(failures.join('\n'));
	}
}

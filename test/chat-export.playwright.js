// Run with playwright-cli run-code --filename test/chat-export.playwright.js on a development dashboard.
// API responses are mocked. The test creates no records.
async (page) => {
	const failures = [];
	page.on('pageerror', (error) => failures.push(error.message));
	await page.evaluate(() => {
		const originalFetch = window.fetch;
		const originalApi = window.api;
		const fixture = '**Formatted reply** <span id="strip-id" style="color:red">text</span> <img alt="skip">';
		window.chatExportTest = { requests: [], errors: [], searches: [], fixture };
		const test = window.chatExportTest;
		window.fetch = (url, options) => {
			if (url !== '/api/v1/chat/stream') return originalFetch(url, options);
			return new Promise((resolve) => {
				test.requests.push({ options, resolve });
			});
		};
		window.api = async (method, path, ...args) => {
			if (path === '/chat/conversations?limit=10') {
				if (test.deferHistory) return new Promise((resolve) => { test.resolveHistory = resolve; });
				return { conversations: [{ conversation_id: 'first', title: 'Earlier chat' }] };
			}
			if (path.endsWith('/first/messages')) {
				if (test.historyFails) throw new Error('Unavailable');
				return { messages: [{ id: '2', role: 'assistant', message: fixture }], has_more: true };
			}
			if (path.endsWith('/first/messages?page=2')) return { messages: [{ id: '1', role: 'user', message: 'Older message' }, { id: '2', role: 'assistant', message: fixture }], has_more: false };
			if (path === '/export/status') {
				test.exportFetches = (test.exportFetches || 0) + 1;
				if (test.exportFetches === 1) return { status: 'pending' };
				if (test.exportFetches === 2) return new Promise((resolve) => { test.resolveExport = resolve; });
				return test.exportStatus;
			}
			return originalApi(method, path, ...args);
		};
		window.showError = (message) => test.errors.push(message);
		window.__sections.search.open = (filters) => test.searches.push(filters);
		test.respond = (index, events) => {
			const separator = '\r\n';
			const content = events.map(([event, data]) => `event: ${event}${separator}data: ${JSON.stringify(data)}${separator}${separator}`).join('');
			test.requests[index].resolve(new Response(content));
		};
	});

	const input = page.locator('#chat-input');
	const send = page.locator('#chat-send');
	const messages = page.locator('#chat-messages');
	const history = page.locator('#chat-history-btn');
	const clear = page.locator('#clear-chat');
	const exportScope = page.locator('#settings-modal-body .export-settings');
	const startRequest = async (text, count) => {
		await input.fill(text);
		await input.press('Enter');
		await page.waitForFunction((count) => window.chatExportTest.requests.length === count, count);
	};
	const waitForIdle = async () => {
		await page.waitForFunction(() => !document.getElementById('chat-send').disabled);
	};
	const assertSanitized = async () => {
		const reply = messages.locator('.chat-message.assistant').last();
		if (await reply.locator('strong').textContent() !== 'Formatted reply') throw new Error('Markdown formatting was lost');
		if (await reply.locator('img, [style], #strip-id').count()) throw new Error('Assistant HTML was not sanitized');
	};

	try {
		await startRequest('Initial question', 1);
		await input.fill('Must stay in draft');
		await input.press('Enter');
		if (await input.inputValue() !== 'Must stay in draft') throw new Error('Duplicate submit consumed the draft');
		await page.evaluate(() => {
			const test = window.chatExportTest;
			if (test.requests.length !== 1 || !JSON.parse(test.requests[0].options.body).web_search) throw new Error('Duplicate request or missing web search flag');
			test.respond(0, [['token', { text: test.fixture }], ['done', { conversation_id: 'live' }]]);
		});
		await waitForIdle();
		await assertSanitized();

		await startRequest('Truncated stream', 2);
		await page.evaluate(() => window.chatExportTest.respond(1, [['token', { text: 'Incomplete reply' }]]));
		await waitForIdle();
		if (!/interrupted/.test(await messages.textContent()) || /Incomplete reply/.test(await messages.textContent())) throw new Error('Truncated reply treated as complete');

		await startRequest('Discarded question', 3);
		await clear.click();
		await startRequest('Current question', 4);
		await page.evaluate(() => {
			const test = window.chatExportTest;
			if (!test.requests[2].options.signal.aborted || JSON.parse(test.requests[3].options.body).conversation_id) throw new Error('New chat did not isolate the stream');
			test.respond(2, [['error', { error: 'Stale failure' }]]);
		});
		await page.waitForFunction(() => document.querySelector('.chat-thinking') && document.getElementById('chat-send').disabled);
		await history.click();
		await page.getByRole('button', { name: 'Earlier chat' }).waitFor();
		await page.evaluate(() => {
			const test = window.chatExportTest;
			if (!test.requests[3].options.signal.aborted) throw new Error('History did not cancel the current stream');
			test.respond(3, [['done', { conversation_id: 'stale', search_filters: { query: 'stale' } }]]);
			test.historyFails = true;
		});
		await page.getByRole('button', { name: 'Earlier chat' }).click();
		await page.waitForFunction(() => window.chatExportTest.errors.length === 1);
		if (!/Current question/.test(await messages.textContent()) || /Stale failure/.test(await messages.textContent())) throw new Error('Failed history request lost the transcript or exposed a stale error');
		await page.evaluate(() => { window.chatExportTest.historyFails = false; });
		await page.getByRole('button', { name: 'Earlier chat' }).click();
		await page.getByRole('button', { name: 'Load older messages' }).waitFor();
		await assertSanitized();
		await page.getByRole('button', { name: 'Load older messages' }).click();
		await page.waitForFunction(() => document.querySelector('#chat-messages .chat-msg-row')?.textContent.includes('Older message'));
		if (await messages.locator('.chat-msg-row').count() !== 2) throw new Error('Older page repeated a loaded message');

		await startRequest('Scope test', 5);
		await page.evaluate(() => {
			const test = window.chatExportTest;
			window.currentProjectId = 'changed';
			window.dispatchEvent(new CustomEvent('search-project-changed', { detail: { project_id: 'changed' } }));
			if (!test.requests[4].options.signal.aborted) throw new Error('Scope change did not cancel the stream');
			test.respond(4, [['done', { search_filters: { query: 'stale scope' } }]]);
		});
		await startRequest('Search from chat', 6);
		await page.evaluate(() => window.chatExportTest.respond(5, [['done', { search_filters: { query: 'fresh' } }]]));
		await waitForIdle();
		const searches = await page.evaluate(() => window.chatExportTest.searches.map((result) => result.query));
		if (searches.join(',') !== 'fresh') throw new Error('Stale search filters were applied');

		await page.evaluate(() => { window.chatExportTest.deferHistory = true; });
		await history.click();
		await page.waitForFunction(() => window.chatExportTest.resolveHistory);
		await clear.click();
		await page.evaluate(() => { window.chatExportTest.deferHistory = false; });
		await history.click();
		await page.getByRole('button', { name: 'Earlier chat' }).waitFor();
		await page.evaluate(() => window.chatExportTest.resolveHistory({ conversations: [] }));
		await waitForIdle();
		if (await messages.getByText('No previous conversations.').count()) throw new Error('Old history request replaced the latest history');

		await page.evaluate(() => window.openSettingsModal('/settings/export'));
		await exportScope.getByText('Export is being prepared…').waitFor();
		await page.waitForFunction(() => window.chatExportTest.resolveExport);
		await page.waitForTimeout(3100);
		await page.evaluate(() => {
			const test = window.chatExportTest;
			if (test.exportFetches !== 2) throw new Error('Export status polling overlapped a pending request');
			test.resolveExport({ status: 'ready', expires_at: new Date(Date.now() + 3000).toISOString(), token: 'valid', email_sent: false });
		});
		await exportScope.getByRole('link', { name: 'Download ZIP' }).waitFor();
		if (await exportScope.getByText('A download link was sent to your email.').isVisible()) throw new Error('Export promised unconfirmed email');
		await exportScope.getByText('The download link expired.', { exact: false }).waitFor({ timeout: 15_000 });
		if (await exportScope.getByRole('link', { name: 'Download ZIP' }).count()) throw new Error('Expired link remained visible');
		await page.evaluate(() => {
			window.chatExportTest.exportStatus = { status: 'failed', error: 'Export error <b id="export-unsafe">literal</b>' };
			return window.openSettingsModal('/settings/export');
		});
		await exportScope.getByText('Export error <b id="export-unsafe">literal</b>').waitFor();
		if (await page.locator('#export-unsafe').count()) throw new Error('Export error was rendered as HTML');
		await page.evaluate(() => {
			window.chatExportTest.exportStatus = { status: null };
			return window.openSettingsModal('/settings/export');
		});
		if (!(await exportScope.getByRole('button', { name: 'Export Data' }).isEnabled())) throw new Error('Empty export status blocked a new export');
		if (failures.length) throw new Error(failures.join('\n'));
	} finally {
		await page.reload();
	}
};

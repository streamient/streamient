/**
* AI Chat sidebar logic
*/
let currentConversationId = null;
let currentChatResults = [];

function chatResultRef(item) {
	if (!item) return null;
	const id = String(item.source_id || item._id || item.id || '').trim();
	const type = String(item._type || item.type || '').trim();
	if (!id || !type || /^decision-[a-f0-9]{24}$/.test(id)) return null;
	return {
		id,
		type,
		version: item.version || item.updatedAt || '',
		project_id: String(item.project_id || item.project || '').trim(),
	};
}

function compactChatResults(results) {
	if (!Array.isArray(results)) return [];
	return results.map(chatResultRef).filter(Boolean).slice(0, 100);
}

function dismissChatResults() {
	currentChatResults = [];
	document.getElementById('chat-results-panel')?.classList.add('d-none');
	document.getElementById('page-content')?.classList.remove('d-none');
}

function initChat() {
	const input = document.getElementById('chat-input');
	const sendBtn = document.getElementById('chat-send');
	const messagesEl = document.getElementById('chat-messages');
	const clearBtn = document.getElementById('clear-chat');
	const historyBtn = document.getElementById('chat-history-btn');
	const projectFilter = document.getElementById('chat-project-filter');
	const resultsPanel = document.getElementById('chat-results-panel');
	const resultsList = document.getElementById('chat-results-list');
	const closeResultsBtn = document.getElementById('close-chat-results');
	const assistantAvatarTemplate = document.getElementById('chat-assistant-avatar-template');

	if (!input || !sendBtn || !messagesEl || !assistantAvatarTemplate) return;

	function createAssistantAvatar() {
		return assistantAvatarTemplate.content.cloneNode(true);
	}

	function resizeChatInput() {
		input.style.height = 'auto';
		const maxHeight = 140;
		const nextHeight = Math.min(input.scrollHeight, maxHeight);
		input.style.height = nextHeight + 'px';
		input.style.overflowY = input.scrollHeight > maxHeight ? 'auto' : 'hidden';
	}

	// Populate the filter without overwriting a scope chosen while the options load.
	const projectFilterReady = loadProjectFilter().then(() => {
		if (projectFilter) projectFilter.value = scopeProject;
	});
	let activeProject = window.currentProjectId || '';
	let scopeProject = activeProject;
	let activeSend = null;
	let activeHistory = null;
	let historyList = null;
	let olderMessages = null;
	let interacted = false;
	const chatWelcome = document.getElementById('chat-welcome');

	function updateSendState() {
		sendBtn.disabled = Boolean(activeSend || activeHistory);
	}

	function stopSend() {
		if (!activeSend) return;
		activeSend.controller.abort();
		activeSend.pendingRow?.remove();
		activeSend = null;
	}

	function stopHistory() {
		if (!activeHistory) return;
		activeHistory.control.disabled = false;
		activeHistory = null;
	}

	function resetChat() {
		interacted = true;
		stopSend();
		stopHistory();
		updateSendState();
		currentConversationId = null;
		historyList = null;
		olderMessages = null;
		dismissChatResults();
		messagesEl.replaceChildren();
		if (chatWelcome) {
			chatWelcome.classList.remove('d-none');
			messagesEl.appendChild(chatWelcome);
		}
	}

	function syncProject(fromPageEvent = false) {
		const project = window.currentProjectId || '';
		if (project === activeProject && !fromPageEvent) return;
		activeProject = project;
		if (project === scopeProject) return;
		scopeProject = project;
		if (projectFilter) projectFilter.value = project;
		resetChat();
	}

	projectFilter?.addEventListener('change', () => {
		const project = window.currentProjectId || '';
		if (activeProject === project && scopeProject === projectFilter.value) return;
		activeProject = project;
		scopeProject = projectFilter.value;
		resetChat();
	});
	window.addEventListener('search-project-changed', () => syncProject(true));
	chatWelcome?.querySelectorAll('.chat-example-btn').forEach((btn) => {
		btn.addEventListener('click', () => {
			syncProject();
			if (activeSend || activeHistory) return;
			input.value = btn.textContent;
			sendMessage();
		});
	});
	closeResultsBtn?.addEventListener('click', dismissChatResults);

	function renderAssistant(bubble, markdown) {
		if (window.marked && window.DOMPurify?.isSupported) {
			bubble.replaceChildren(window.DOMPurify.sanitize(window.marked.parse(markdown), {
				ALLOWED_TAGS: ['a', 'b', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'],
				ALLOWED_ATTR: ['href', 'start', 'title'],
				ALLOW_ARIA_ATTR: false,
				ALLOW_DATA_ATTR: false,
				RETURN_DOM_FRAGMENT: true,
			}));
		} else {
			bubble.textContent = markdown;
		}
	}

	function createMessage(role, text) {
		const row = document.createElement('div');
		row.className = `chat-msg-row ${role}`;
		const bubble = document.createElement('div');
		bubble.className = `chat-message ${role}`;
		if (role === 'user') {
			bubble.textContent = text;
			row.innerHTML = makeAvatar(__user_name, 'xs');
		} else {
			renderAssistant(bubble, text);
			row.appendChild(createAssistantAvatar());
		}
		row.appendChild(bubble);
		return row;
	}

	function addMessage(role, text) {
		const scrollBefore = messagesEl.scrollTop;
		messagesEl.appendChild(createMessage(role, text));
		messagesEl.scrollTop = role === 'user' ? messagesEl.scrollHeight : scrollBefore;
	}

	async function sendMessage() {
		syncProject();
		const query = input.value.trim();
		if (!query || activeSend || activeHistory) return;
		interacted = true;
		const request = { controller: new AbortController(), pendingRow: null };
		activeSend = request;
		const isCurrent = () => {
			syncProject();
			return activeSend === request;
		};
		updateSendState();
		historyList?.remove();
		historyList = null;
		chatWelcome?.classList.add('d-none');
		addMessage('user', query);
		input.value = '';
		resizeChatInput();

		const thinkingRow = document.createElement('div');
		thinkingRow.className = 'chat-msg-row assistant';
		thinkingRow.appendChild(createAssistantAvatar());
		const bubble = document.createElement('div');
		bubble.className = 'chat-message assistant';
		bubble.innerHTML = '<span class="chat-thinking"><span>.</span><span>.</span><span>.</span></span>';
		thinkingRow.appendChild(bubble);
		messagesEl.appendChild(thinkingRow);
		request.pendingRow = thinkingRow;
		messagesEl.scrollTop = messagesEl.scrollHeight;

		try {
			const body = {
				query,
				conversation_id: currentConversationId,
				project_id: scopeProject || undefined,
				context_results: currentChatResults,
				web_search: true,
			};
			const res = await fetch('/api/v1/chat/stream', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode ? { 'X-Streamient-Demo': '1' } : {}) },
				body: JSON.stringify(body),
				signal: request.controller.signal,
			});
			if (!isCurrent()) return;
			if (typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode && res.status === 410) {
				window.location.href = '/dashboard?demo=false';
				return;
			}
			if (res.status === 401 || (res.redirected && new URL(res.url).pathname.startsWith('/login'))) {
				return redirectToLogin();
			}
			if (res.status === 429) {
				const data = await res.json().catch(() => null);
				if (!isCurrent()) return;
				let message = data?.error || 'Daily AI limit reached — please try again tomorrow.';
				if (data?.code === 'AI_DAILY_LIMIT' && data?.upgrade_url) message += ` [View account limits](${data.upgrade_url})`;
				renderAssistant(bubble, message);
				request.pendingRow = null;
				return;
			}
			if (!res.ok || !res.body) {
				const contentType = res.headers.get('Content-Type') || '';
				const data = contentType.includes('application/json') ? await res.json().catch(() => null) : null;
				throw new Error(data?.error || 'Stream request failed');
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			let markdown = '';
			let terminal = null;
			try {
				while (!terminal) {
					const { done, value } = await reader.read();
					if (!isCurrent()) return;
					if (done) throw new Error('The reply was interrupted. Please try again.');

					buffer += decoder.decode(value, { stream: true });
					const frames = buffer.split(/\r?\n\r?\n/);
					buffer = frames.pop();
					for (const frame of frames) {
						const lines = frame.split(/\r?\n/);
						const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
						if (!['token', 'done', 'error'].includes(event)) continue;
						const payload = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
						const data = JSON.parse(payload);
						if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The reply could not be read.');
						if (event === 'error') throw new Error(data.error || 'Stream error');
						if (event === 'done') {
							terminal = data;
							break;
						}
						if (typeof data.text !== 'string') throw new Error('The reply could not be read.');
						markdown += data.text;
						renderAssistant(bubble, markdown);
					}
				}
			} finally {
				void reader.cancel().catch(() => {});
				reader.releaseLock();
			}

			if (!markdown) thinkingRow.remove();
			request.pendingRow = null;
			if (terminal.conversation_id) currentConversationId = terminal.conversation_id;
			if (terminal.conversation_reset) addMessage('assistant', 'Your previous chat thread expired, so I started a new conversation for this reply.');
			if (terminal.search_filters) currentConversationId = null;
			if (olderMessages && olderMessages.conversationId !== currentConversationId) {
				olderMessages.button.remove();
				olderMessages = null;
			}
			if (!terminal.search_filters && terminal.display_in === 'panel') {
				if (terminal.results?.length) renderResults(terminal.results, resultsList, resultsPanel);
				else dismissChatResults();
			}
			if (terminal.action?.type === 'move_to_project' && terminal.action.failed_items?.length) {
				const failed = new Set(terminal.action.failed_items.map((item) => `${item.type}:${item.id}`));
				for (const card of resultsList.querySelectorAll('.chat-result-card')) {
					if (!failed.has(card.dataset.recordKey)) card.remove();
				}
				currentChatResults = terminal.action.failed_items;
			}
			if (terminal.action?.completed) {
				if (terminal.action.type === 'move_to_project') dismissChatResults();
				addMessage('assistant', `✓ Action completed: ${terminal.action.type}`);
			}
			if (terminal.search_filters) await window.__sections.search.open(terminal.search_filters);
		} catch (err) {
			if (!isCurrent()) return;
			request.pendingRow?.remove();
			addMessage('assistant', 'Error: ' + (err.message || 'Failed to send message'));
		} finally {
			if (isCurrent()) {
				activeSend = null;
				updateSendState();
				input.focus();
			}
		}
	}

	sendBtn.addEventListener('click', sendMessage);
	input.addEventListener('input', resizeChatInput);
	input.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			sendMessage();
		}
	});
	resizeChatInput();
	clearBtn?.addEventListener('click', resetChat);

	async function loadHistory(control, load, apply, errorMessage) {
		syncProject();
		if (control.disabled || !control.isConnected) return;
		interacted = true;
		stopSend();
		stopHistory();
		const request = { control };
		activeHistory = request;
		control.disabled = true;
		updateSendState();
		try {
			const data = await load();
			syncProject();
			if (activeHistory === request) apply(data);
		} catch {
			syncProject();
			if (activeHistory === request) showError(errorMessage);
		} finally {
			if (activeHistory === request) {
				stopHistory();
				updateSendState();
			}
		}
	}

	function historyRows(messages, seen) {
		const rows = document.createDocumentFragment();
		for (const { id, role, message } of messages) {
			if (id && seen.has(id)) continue;
			if (id) seen.add(id);
			rows.appendChild(createMessage(role === 'user' ? 'user' : 'assistant', message));
		}
		return rows;
	}

	function showConversation(conversation, { messages, has_more }) {
		const seen = new Set();
		const rows = historyRows(messages, seen);
		currentConversationId = conversation.conversation_id;
		historyList = null;
		olderMessages = null;
		dismissChatResults();
		messagesEl.replaceChildren(rows);
		if (!messages.length) addMessage('assistant', 'There are no messages in this conversation.');
		if (has_more) {
			const button = document.createElement('button');
			button.className = 'btn btn-sm btn-outline-secondary mb-2';
			button.type = 'button';
			button.textContent = 'Load older messages';
			const paging = { button, conversationId: currentConversationId, page: 2 };
			olderMessages = paging;
			button.addEventListener('click', () => loadHistory(button, () => api('GET', `${conversation.path}?page=${paging.page}`), ({ messages, has_more }) => {
				const rows = historyRows(messages, seen);
				const previousHeight = messagesEl.scrollHeight;
				const previousTop = messagesEl.scrollTop;
				const overflowAnchor = messagesEl.style.overflowAnchor;
				messagesEl.style.overflowAnchor = 'none';
				button.after(rows);
				paging.page++;
				if (!has_more) {
					button.remove();
					olderMessages = null;
				}
				messagesEl.scrollTop = previousTop + messagesEl.scrollHeight - previousHeight;
				messagesEl.style.overflowAnchor = overflowAnchor;
			}, 'Could not load older messages.'));
			messagesEl.prepend(button);
		}
		messagesEl.scrollTop = messagesEl.scrollHeight;
	}

	historyBtn?.addEventListener('click', () => loadHistory(historyBtn, () => api('GET', '/chat/conversations?limit=10'), ({ conversations }) => {
		const list = document.createElement('div');
		list.className = 'mb-3';
		const header = document.createElement('strong');
		header.textContent = conversations.length ? 'Recent conversations' : 'No previous conversations.';
		list.appendChild(header);
		for (const conversation of conversations) {
			const item = document.createElement('button');
			item.className = 'chat-history-item btn btn-sm btn-outline-secondary d-block text-start w-100 mt-1';
			item.type = 'button';
			item.textContent = conversation.title || `Conversation ${conversation.conversation_id.slice(0, 8)}`;
			const path = `/chat/conversations/${encodeURIComponent(conversation.conversation_id)}/messages`;
			item.addEventListener('click', () => loadHistory(item, () => api('GET', path), (data) => showConversation({ ...conversation, path }, data), 'Could not load this conversation.'));
			list.appendChild(item);
		}
		historyList?.remove();
		historyList = list;
		messagesEl.prepend(list);
		messagesEl.scrollTop = 0;
	}, 'Could not load conversations.'));

	if (typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode && __streamient_demo_scene?.name === 'search' && __streamient_demo_scene.path === window.location.pathname && __streamient_demo_scene.chat_query && !window.__streamientDemoChatSceneApplied) {
		window.__streamientDemoChatSceneApplied = true;
		void projectFilterReady.then(() => {
			syncProject();
			if (interacted) return;
			if (__streamient_demo_scene.project_id) scopeProject = __streamient_demo_scene.project_id;
			if (projectFilter) projectFilter.value = scopeProject;
			input.value = __streamient_demo_scene.chat_query;
			sendMessage();
		});
	}
}

async function loadProjectFilter() {
	const select = document.getElementById('chat-project-filter');
	if (!select) return;

	try {
		const res = await api('GET', '/projects');
		const projects = res.projects || res;
		if (!Array.isArray(projects)) return;

		projects.forEach((p) => {
			const opt = document.createElement('option');
			opt.value = p._id;
			opt.textContent = p.name;
			select.appendChild(opt);
		});

		// With a single project the "All projects" vs project distinction is
		// meaningless (e.g. the Free plan), so hide the filter entirely.
		const wrap = document.getElementById('chat-project-filter-wrap');
		if (wrap) wrap.classList.toggle('d-none', projects.length <= 1);
	} catch {
		// silently fail
	}
}

function renderResults(results, listEl, panelEl) {
	const pageContent = document.getElementById('page-content');
	currentChatResults = compactChatResults(results);
	listEl.innerHTML = '';
	panelEl.classList.remove('d-none');
	pageContent?.classList.add('d-none');

	results.forEach((item) => {
		const card = document.createElement('div');
		card.className = 'card mb-2 chat-result-card';
		const ref = chatResultRef(item);
		if (ref) card.dataset.recordKey = `${ref.type}:${ref.id}`;
		card.style.cursor = 'pointer';
		card.addEventListener('click', () => openResultModal(item));

		const body = document.createElement('div');
		body.className = 'card-body p-3';

		const badge = document.createElement('span');
		badge.className = `badge st-result-type-badge ${typeBadgeClass(item._type)} me-2`;
		badge.textContent = item._type;

		const titleSpan = document.createElement('strong');
		titleSpan.className = 'text-truncate';
		titleSpan.textContent = item.title || item.url || 'Untitled';

		const titleRow = document.createElement('div');
		titleRow.className = 'd-flex align-items-center gap-1';
		titleRow.appendChild(badge);
		titleRow.appendChild(titleSpan);

		// Date
		const ts = item.updated_at || item.created_at || item.crawled_at;
		if (ts) {
			const dateEl = document.createElement('small');
			dateEl.className = 'text-muted text-nowrap flex-shrink-0 ms-auto';
			dateEl.dataset.dateValue = String(Number(ts) * 1000);
			dateEl.dataset.dateFormat = 'locale';
			dateEl.dataset.dateOptions = JSON.stringify({ year: 'numeric', month: 'short', day: 'numeric' });
			dateEl.textContent = window.StreamientDateFormat?.formatLocale(Number(ts) * 1000, { year: 'numeric', month: 'short', day: 'numeric' }) || '';
			titleRow.appendChild(dateEl);
		}

		body.appendChild(titleRow);

		const snippet = item.text_content || item.content || item.description || item.excerpt || '';
		if (snippet) {
			const text = document.createElement('p');
			text.className = 'card-text text-muted small mb-0 mt-1';
			text.textContent = snippet.slice(0, 200) + (snippet.length > 200 ? '...' : '');
			body.appendChild(text);
		}

		card.appendChild(body);
		listEl.appendChild(card);
	});
}

// ── Universal Item Modal (create / edit / preview) ───────────────

let rmEditor = null;
let rmCurrentId = null;
let rmCurrentType = null;
let rmContent = '';
let rmTextContent = '';
let rmMarkdownContent = '';
let rmIsObsidianSynced = false;
let rmObsidianConnectionId = '';
let rmSelectedLinks = [];
let rmOriginalLinks = [];
let rmTagConnections = [];
let rmRelDropdown = null;
let rmRelDebounce = null;
let rmRelHighlightIdx = -1;
let rmUrlPagesRequestSeq = 0;
let rmUrlPagesPage = 1;
let rmUrlPagesPerPage = 100;
let rmUrlPagesTotal = 0;
let rmUrlPagesLoaded = 0;
let rmUrlCrawlEnabled = false;
let rmUrlCrawlDisableConfirmed = false;
let rmUrlPageTextCache = new Map();
let rmUrlPageTextRequestSeq = 0;
let rmUrlCrawlItemCounter = 0;
let rmEmailBodyText = '';
let rmEmailHtml = '';
let rmEmailHtmlHasRemoteImages = false;
let rmEmailBodyMode = 'text';
let rmEmailThemeMode = 'dark';
let rmEmailSubject = '';
let rmEmailFrom = '';
let rmEmailRemoteImagesLoaded = false;
let rmEmailBodyLoaded = false;
let rmModalSeq = 0;
let rmRecordReady = false;
let rmExpectedUpdatedAt = null;
let rmSavedDraft = null;
let rmMutationPending = false;
let rmRelSearchSeq = 0;
let rmPreviewSeq = 0;

const rmRecordEndpoints = { notes: 'notes', memory: 'memories', urls: 'urls' };
const rmRecordFields = { notes: 'note', memory: 'memory', urls: 'url' };

function rmIsDemoReadOnly() {
	return typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode;
}

function rmCanMutate() {
	return rmRecordReady && !rmMutationPending && !rmIsDemoReadOnly() && (!rmCurrentId || !!rmExpectedUpdatedAt);
}

function rmSetMutationControls() {
	document.getElementById('rm-save-btn').disabled = !rmCanMutate();
	const deleteBtn = document.getElementById('rm-delete-btn');
	deleteBtn.disabled = !rmCanMutate() || !rmCurrentId;
	deleteBtn.classList.toggle('d-none', !rmCurrentId || !rmRecordEndpoints[rmCurrentType] || rmIsDemoReadOnly());
	document.getElementById('result-modal-body').inert = rmMutationPending;
	rmSetUrlCrawlActionState();
}

function rmApplyDemoReadOnly() {
	if (!rmIsDemoReadOnly()) return;
	for (const id of ['rm-note-title', 'rm-note-tags', 'rm-memory-title', 'rm-memory-tags', 'rm-memory-source', 'rm-url-input', 'rm-url-title', 'rm-url-description']) {
		const element = document.getElementById(id);
		if (element) element.readOnly = true;
	}
	const crawl = document.getElementById('rm-url-crawl');
	if (crawl) crawl.disabled = true;
	document.querySelectorAll('.rm-link-search').forEach((element) => { element.disabled = true; });
}

function rmShowModal(modalEl) {
	const modal = BsModal.getOrCreateInstance(modalEl);
	if (!modalEl.classList.contains('show')) modal.show();
	return modal;
}

function rmCleanupModalBackdrops() {
	if (document.querySelector('.modal.show')) return;
	document.querySelectorAll('.modal-backdrop').forEach((backdrop) => backdrop.remove());
	document.body.classList.remove('modal-open');
	document.body.style.removeProperty('overflow');
	document.body.style.removeProperty('padding-right');
}

/**
 * Open the universal item modal.
 * @param {string} type - 'notes' | 'memory' | 'urls'
 * @param {string|null} id - Record ID for edit mode, null for create
 * @param {object} defaults - Creation defaults or the expected evidence project and revision
 */
async function openItemModal(type, id, defaults = {}) {
	const modalEl = document.getElementById('chat-result-modal');
	if (!modalEl) return;
	if (rmIsDemoReadOnly() && !id) return;

	const titleEl = document.getElementById('result-modal-title');
	const badgeEl = document.getElementById('result-modal-badge');
	const loadingEl = document.getElementById('result-modal-loading');
	const saveBtn = document.getElementById('rm-save-btn');

	// Reset
	rmCleanup();
	document.getElementById('result-modal-note').classList.add('d-none');
	document.getElementById('result-modal-memory').classList.add('d-none');
	document.getElementById('result-modal-url').classList.add('d-none');
	document.getElementById('result-modal-email').classList.add('d-none');
	loadingEl.classList.add('d-none');
	saveBtn.classList.toggle('d-none', rmIsDemoReadOnly());

	rmCurrentType = type;
	rmCurrentId = id || null;
	const openSeq = ++rmModalSeq;

	modalEl.dataset.managaniFeature = ({ notes: 'notes', memory: 'memories', urls: 'urls' })[type] || 'records';
	const typeLabels = { notes: 'Note', memory: 'Memory', urls: 'URL' };
	const isCreate = !id;
	titleEl.textContent = isCreate ? `New ${typeLabels[type] || type}` : (defaults.title || defaults.url || 'Loading...');
	badgeEl.className = `badge st-result-type-badge ${typeBadgeClass(type)} me-2`;
	badgeEl.textContent = typeLabels[type] || type;

	rmSetMutationControls();
	rmShowModal(modalEl);

	if (isCreate) {
		rmPopulate(type, defaults);
		// Start in edit mode for create
		if (type === 'notes') rmShowNoteEdit();
		else if (type === 'memory') rmShowMemoryEdit();
		rmRecordReady = true;
		rmSetMutationControls();
	} else {
		loadingEl.classList.remove('d-none');
		try {
			const [res, connections] = await Promise.all([
				api('GET', `/${rmRecordEndpoints[type]}/${id}`),
				api('GET', `/connections/${id}`),
			]);
			if (openSeq !== rmModalSeq) return;
			const record = res[rmRecordFields[type]] || res;
			const expected = defaults.evidence;
			const changed = 'The source changed or moved. Refresh the project to review it.';
			if (expected && (record.in_trash || record.project !== expected.projectId || record.updatedAt !== expected.at)) throw new Error(changed);
			if (!rmIsDemoReadOnly() && !Number.isFinite(Date.parse(record.updatedAt))) throw new Error('The record version is unavailable.');
			if (record.obsidian_source?.file_id && (type === 'notes' || type === 'memory')) {
				const query = expected ? '?' + new URLSearchParams({ record_id: id, project_id: expected.projectId, expected_updated_at: expected.at }) : '';
				const contentResponse = await fetch(`/api/v1/obsidian/files/${encodeURIComponent(record.obsidian_source.file_id)}/content${query}`);
				if (openSeq !== rmModalSeq) return;
				if (expected && [404, 409].includes(contentResponse.status)) throw new Error(changed);
				if (!contentResponse.ok || contentResponse.redirected) throw new Error('Failed to load canonical Markdown');
				record.markdown_content = await contentResponse.text();
				if (openSeq !== rmModalSeq) return;
			}
			titleEl.textContent = record.title || record.url || 'Untitled';
			rmExpectedUpdatedAt = record.updatedAt;
			rmOriginalLinks = rmLinksFromResponse(id, connections.links);
			rmSelectedLinks = [...new Map(rmOriginalLinks.map((link) => [link.id, { ...link }])).values()];
			rmTagConnections = connections.tag_connections || [];
			rmPopulate(type, record);
			rmSavedDraft = rmReadDraft(type);
			rmRecordReady = true;
			rmSetMutationControls();
			loadingEl.classList.add('d-none');
			void rmResolveLinkTitles(openSeq, rmOriginalLinks);
		} catch (err) {
			if (openSeq !== rmModalSeq) return;
			loadingEl.textContent = `Failed to load. Close and reopen the record to try again. ${err.message || ''}`;
		}
	}
}

/**
 * Open modal from a chat search result item (may include pages/unknown types).
 */
async function openResultModal(item) {
	if (item._type === 'vault_files' && item.id) {
		window.open(`/api/v1/obsidian/files/${encodeURIComponent(item.id)}/content`, '_blank', 'noopener');
		return;
	}
	const editableTypes = ['notes', 'memory', 'urls'];
	const decision = /^decision-[a-f0-9]{24}$/.test(item.id || '');
	if (!decision && editableTypes.includes(item._type) && item.id) {
		return openItemModal(item._type, item.id, item);
	}
	if (item._type === 'emails' && item.id) {
		return openEmailModal(item);
	}
	// Pages or unknown — read-only preview
	const modalEl = document.getElementById('chat-result-modal');
	if (!modalEl) return;
	modalEl.dataset.managaniFeature = item._type === 'pages' ? 'urls' : 'records';

	rmCleanup();
	rmCurrentType = item._type || 'preview';
	document.getElementById('result-modal-note').classList.add('d-none');
	document.getElementById('result-modal-memory').classList.add('d-none');
	document.getElementById('result-modal-url').classList.add('d-none');
	document.getElementById('result-modal-email').classList.add('d-none');
	document.getElementById('rm-save-btn').classList.add('d-none');
	document.getElementById('rm-delete-btn').classList.add('d-none');

	document.getElementById('result-modal-title').textContent = item.title || item.url || 'Untitled';
	document.getElementById('result-modal-badge').className = `badge st-result-type-badge ${typeBadgeClass(item._type)} me-2`;
	document.getElementById('result-modal-badge').textContent = decision ? 'Decision' : item._type;

	const loadingEl = document.getElementById('result-modal-loading');
	loadingEl.classList.remove('d-none');
	let html = '';
	if (item.url) html += `<div class="mb-2"><a href="${escapeHtml(item.url)}" target="_blank">${escapeHtml(item.url)}</a></div>`;
	const text = item.text_content || item.attachment_text_content || item.content || item.description || item.excerpt || '';
	if (text) html += `<div class="text-muted" style="white-space:pre-wrap">${escapeHtml(text.slice(0, 3000))}</div>`;
	loadingEl.innerHTML = html || '<p class="text-muted">No content available</p>';

	rmShowModal(modalEl);
}

function formatList(values) {
	if (!Array.isArray(values) || !values.length) return '—';
	return values.join(', ');
}

function rmShowEmailDetails() {
	document.getElementById('rm-email-tab-details')?.classList.add('active');
	document.getElementById('rm-email-tab-body')?.classList.remove('active');
	document.getElementById('rm-email-pane-details')?.classList.remove('d-none');
	document.getElementById('rm-email-pane-body')?.classList.add('d-none');
}

function rmShowEmailBody() {
	document.getElementById('rm-email-tab-details')?.classList.remove('active');
	document.getElementById('rm-email-tab-body')?.classList.add('active');
	document.getElementById('rm-email-pane-details')?.classList.add('d-none');
	document.getElementById('rm-email-pane-body')?.classList.remove('d-none');
	if (rmEmailBodyLoaded) return;
	rmRenderEmailBody();
	rmEmailBodyLoaded = true;
}

function rmEmailHtmlWithRemoteImages() {
	if (!window.kkEmailIframeRenderer) return rmEmailHtml;
	return window.kkEmailIframeRenderer.htmlWithRemoteImages(rmEmailHtml, rmEmailRemoteImagesLoaded);
}

function rmInitEmailFrameResize(frame) {
	window.kkEmailIframeRenderer?.initResize(frame);
}

function rmSetEmailBodyMode(mode) {
	rmEmailBodyMode = mode === 'html' && rmEmailHtml ? 'html' : 'text';
	document.getElementById('rm-email-html-btn')?.classList.toggle('active', rmEmailBodyMode === 'html');
	document.getElementById('rm-email-text-btn')?.classList.toggle('active', rmEmailBodyMode === 'text');
	rmRenderEmailBody();
}

function rmSetEmailThemeMode(mode) {
	rmEmailThemeMode = mode === 'original' ? 'original' : 'dark';
	document.getElementById('rm-email-dark-btn')?.classList.toggle('active', rmEmailThemeMode === 'dark');
	document.getElementById('rm-email-original-btn')?.classList.toggle('active', rmEmailThemeMode === 'original');
	rmRenderEmailBody();
}

function rmRenderEmailBody() {
	const frame = document.getElementById('rm-email-html-frame');
	const textEl = document.getElementById('rm-email-text-content');
	const htmlBtn = document.getElementById('rm-email-html-btn');
	const textBtn = document.getElementById('rm-email-text-btn');
	const themeGroup = document.getElementById('rm-email-theme-mode');
	const loadImagesBtn = document.getElementById('rm-email-load-images-btn');
	if (!frame || !textEl) return;

	const hasHtml = Boolean(rmEmailHtml);
	const hasRemoteImages = hasHtml && rmEmailHtmlHasRemoteImages && !rmEmailRemoteImagesLoaded;
	if (htmlBtn) htmlBtn.disabled = !hasHtml;
	if (textBtn) textBtn.disabled = !rmEmailBodyText;
	if (!hasHtml && rmEmailBodyMode === 'html') rmEmailBodyMode = 'text';
	if (themeGroup) themeGroup.classList.toggle('d-none', !hasHtml || rmEmailBodyMode !== 'html');
	if (loadImagesBtn) loadImagesBtn.classList.toggle('d-none', !hasRemoteImages || rmEmailBodyMode !== 'html');

	frame.classList.toggle('d-none', rmEmailBodyMode !== 'html');
	textEl.classList.toggle('d-none', rmEmailBodyMode !== 'text');

	if (rmEmailBodyMode === 'html') {
		rmInitEmailFrameResize(frame);
		if (window.kkEmailIframeRenderer) {
			frame.srcdoc = window.kkEmailIframeRenderer.buildSrcdoc({
				html: rmEmailHtmlWithRemoteImages(),
				loadRemoteImages: rmEmailRemoteImagesLoaded,
				theme: rmEmailThemeMode,
				subject: rmEmailSubject,
				from: rmEmailFrom,
			});
		}
	} else {
		frame.removeAttribute('srcdoc');
		textEl.textContent = rmEmailBodyText || 'No content available.';
	}

	document.getElementById('rm-email-html-btn')?.classList.toggle('active', rmEmailBodyMode === 'html');
	document.getElementById('rm-email-text-btn')?.classList.toggle('active', rmEmailBodyMode === 'text');
	document.getElementById('rm-email-dark-btn')?.classList.toggle('active', rmEmailThemeMode === 'dark');
	document.getElementById('rm-email-original-btn')?.classList.toggle('active', rmEmailThemeMode === 'original');
}

function rmSetEmailThreadVisibility(visible) {
	const mainCol = document.getElementById('rm-email-main-col');
	const threadCol = document.getElementById('rm-email-thread-col');
	if (!mainCol || !threadCol) return;
	threadCol.classList.toggle('d-none', !visible);
	mainCol.classList.toggle('col-md-8', !!visible);
	mainCol.classList.toggle('col-md-12', !visible);
}

function rmResetEmailView() {
	rmEmailBodyText = '';
	rmEmailHtml = '';
	rmEmailHtmlHasRemoteImages = false;
	rmEmailBodyMode = 'text';
	rmEmailThemeMode = window.kkEmailIframeRenderer?.defaultTheme() || 'dark';
	rmEmailSubject = '';
	rmEmailFrom = '';
	rmEmailRemoteImagesLoaded = false;
	rmEmailBodyLoaded = false;
	const frame = document.getElementById('rm-email-html-frame');
	const textEl = document.getElementById('rm-email-text-content');
	const loadImagesBtn = document.getElementById('rm-email-load-images-btn');
	const themeGroup = document.getElementById('rm-email-theme-mode');
	if (frame) {
		frame.classList.add('d-none');
		frame.removeAttribute('srcdoc');
		frame.style.height = '';
	}
	if (textEl) {
		textEl.classList.remove('d-none');
		textEl.textContent = 'Open the Body tab to load content.';
	}
	if (loadImagesBtn) loadImagesBtn.classList.add('d-none');
	if (themeGroup) themeGroup.classList.add('d-none');
	document.getElementById('rm-email-html-btn')?.classList.remove('active');
	document.getElementById('rm-email-text-btn')?.classList.add('active');
	document.getElementById('rm-email-dark-btn')?.classList.toggle('active', rmEmailThemeMode === 'dark');
	document.getElementById('rm-email-original-btn')?.classList.toggle('active', rmEmailThemeMode === 'original');
	if (document.getElementById('rm-email-thread')) {
		document.getElementById('rm-email-thread').innerHTML = '';
	}
	rmSetEmailThreadVisibility(false);
	rmShowEmailDetails();
}

function renderEmailThread(thread = [], currentId) {
	const threadEl = document.getElementById('rm-email-thread');
	if (!threadEl) return;
	const showThread = Array.isArray(thread) && thread.length > 1;
	rmSetEmailThreadVisibility(showThread);
	if (!showThread) {
		threadEl.innerHTML = '';
		return;
	}
	threadEl.innerHTML = thread.map((msg) => {
		const msgId = msg._id || msg.id || '';
		const subject = escapeHtml(msg.subject || '(No subject)');
		const date = msg.createdAt ? window.StreamientDateFormat?.formatLocale(msg.createdAt) || '' : '';
		const active = msgId === currentId ? ' is-active' : '';
		return `<button type="button" class="rm-email-thread-item${active}" data-email-id="${msgId}">
			<div class="rm-email-thread-subject fw-semibold text-truncate">${subject}</div>
			<small class="rm-email-thread-date">${escapeHtml(date)}</small>
		</button>`;
	}).join('');
	threadEl.querySelectorAll('[data-email-id]').forEach((btn) => {
		btn.addEventListener('click', () => {
			const emailId = btn.dataset.emailId;
			if (!emailId) return;
			openEmailModal({ _type: 'emails', id: emailId });
		});
	});
}

function renderEmailDetails(email, thread = []) {
	document.getElementById('rm-email-subject').value = email.subject || '(No subject)';
	document.getElementById('rm-email-from').value = formatList(email.from);
	document.getElementById('rm-email-to').value = formatList(email.to);
	document.getElementById('rm-email-cc').value = formatList(email.cc);
	document.getElementById('rm-email-bcc').value = formatList(email.bcc);
	document.getElementById('rm-email-message-id').value = email.message_id || '—';
	document.getElementById('rm-email-references').value = formatList(email.references);
	rmEmailSubject = email.subject || '';
	rmEmailFrom = formatList(email.from);
	rmEmailBodyText = [email.text_content, email.attachment_text_content]
		.filter(Boolean)
		.join('\n\n');
	rmEmailHtml = email.html_content || '';
	rmEmailHtmlHasRemoteImages = Boolean(email.html_content_has_remote_images);
	rmEmailBodyMode = rmEmailHtml ? 'html' : 'text';
	rmEmailThemeMode = window.kkEmailIframeRenderer?.defaultTheme() || 'dark';
	rmEmailRemoteImagesLoaded = false;
	rmEmailBodyLoaded = false;
	document.getElementById('rm-email-text-content').textContent = 'Open the Body tab to load content.';
	document.getElementById('rm-email-html-btn')?.classList.toggle('active', Boolean(rmEmailHtml));
	if (document.getElementById('rm-email-html-btn')) document.getElementById('rm-email-html-btn').disabled = !rmEmailHtml;
	document.getElementById('rm-email-text-btn')?.classList.toggle('active', !rmEmailHtml);
	document.getElementById('rm-email-theme-mode')?.classList.toggle('d-none', !rmEmailHtml);
	document.getElementById('rm-email-dark-btn')?.classList.toggle('active', rmEmailThemeMode === 'dark');
	document.getElementById('rm-email-original-btn')?.classList.toggle('active', rmEmailThemeMode === 'original');
	document.getElementById('rm-email-load-images-btn')?.classList.toggle('d-none', !rmEmailHtmlHasRemoteImages);
	renderEmailThread(thread, email._id);
}

async function openEmailModal(item) {
	const modalEl = document.getElementById('chat-result-modal');
	if (!modalEl) return;
	const loadingEl = document.getElementById('result-modal-loading');
	const saveBtn = document.getElementById('rm-save-btn');
	const deleteBtn = document.getElementById('rm-delete-btn');
	const titleEl = document.getElementById('result-modal-title');
	const badgeEl = document.getElementById('result-modal-badge');

	rmCleanup();
	const openSeq = ++rmModalSeq;
	rmCurrentType = 'emails';
	modalEl.dataset.managaniFeature = 'emails';
	rmCurrentId = item.id || null;
	document.getElementById('result-modal-note').classList.add('d-none');
	document.getElementById('result-modal-memory').classList.add('d-none');
	document.getElementById('result-modal-url').classList.add('d-none');
	document.getElementById('result-modal-email').classList.remove('d-none');
	saveBtn.classList.add('d-none');
	deleteBtn.classList.add('d-none');
	loadingEl.classList.remove('d-none');
	document.getElementById('rm-email-subject').value = '(Loading...)';
	document.getElementById('rm-email-from').value = '—';
	document.getElementById('rm-email-to').value = '—';
	document.getElementById('rm-email-cc').value = '—';
	document.getElementById('rm-email-bcc').value = '—';
	document.getElementById('rm-email-message-id').value = '—';
	document.getElementById('rm-email-references').value = '—';
	rmResetEmailView();

	titleEl.textContent = item.title || '(No subject)';
	badgeEl.className = `badge st-result-type-badge ${typeBadgeClass('emails')} me-2`;
	badgeEl.textContent = 'Email';

	rmShowModal(modalEl);

	try {
		const [emailRes, threadRes] = await Promise.all([
			api('GET', `/emails/${item.id}`),
			api('GET', `/emails/${item.id}/thread`).catch(() => ({ thread: [] })),
		]);
		if (openSeq !== rmModalSeq) return;
		const email = emailRes.email || emailRes;
		const thread = threadRes.thread || [];
		rmCurrentId = email._id || item.id || null;
		titleEl.textContent = email.subject || '(No subject)';
		renderEmailDetails(email, thread);
		loadingEl.classList.add('d-none');
	} catch (err) {
		if (openSeq !== rmModalSeq) return;
		loadingEl.innerHTML = `<p class="text-danger">Failed to load email: ${escapeHtml(err.message || 'Unknown error')}</p>`;
	}
}

function rmSetUrlParsedText(record = {}) {
	const content = document.getElementById('rm-url-text-content');
	const empty = document.getElementById('rm-url-text-empty');
	const status = document.getElementById('rm-url-text-index-status');
	const text = String(record.text_content || '');
	if (!content || !empty || !status) return;

	content.textContent = text;
	content.classList.toggle('d-none', !text);
	empty.classList.toggle('d-none', !!text);
	empty.textContent = rmCurrentId ? 'No text was parsed for this URL.' : 'Parsed text will appear after this URL is saved.';
	status.className = `badge ${record.is_indexed === true ? 'text-bg-success' : 'text-bg-secondary'}`;
	status.textContent = record.is_indexed === true ? 'Indexed' : 'Not indexed';
}

function rmSetUrlCrawlItemExpanded(item, expanded) {
	const button = item.querySelector('.rm-crawl-text-btn');
	const panel = item.querySelector('.rm-crawl-text-panel');
	const label = item.querySelector('.rm-crawl-text-label');
	if (!button || !panel || !label) return;

	button.setAttribute('aria-expanded', String(expanded));
	panel.classList.toggle('d-none', !expanded);
	label.textContent = expanded ? 'Hide indexed text' : 'View indexed text';
}

function rmSetUrlCrawlItemLoading(item, loading) {
	const button = item.querySelector('.rm-crawl-text-btn');
	const icon = item.querySelector('.rm-crawl-text-icon');
	const spinner = item.querySelector('.rm-crawl-text-spinner');
	const label = item.querySelector('.rm-crawl-text-label');
	if (!button || !icon || !spinner || !label) return;

	button.disabled = loading;
	icon.classList.toggle('d-none', loading);
	spinner.classList.toggle('d-none', !loading);
	if (loading) label.textContent = 'Loading...';
	else label.textContent = button.getAttribute('aria-expanded') === 'true' ? 'Hide indexed text' : 'View indexed text';
}

function rmCollapseUrlCrawlItems(exceptItem = null) {
	const list = document.getElementById('rm-url-crawl-list');
	if (!list) return;
	list.querySelectorAll('.rm-crawl-item').forEach((item) => {
		if (item !== exceptItem) rmSetUrlCrawlItemExpanded(item, false);
	});
}

function rmRenderUrlCrawlText(item, page) {
	const text = String(page.text_content || '');
	const content = item.querySelector('.rm-crawl-text');
	const empty = item.querySelector('.rm-crawl-text-empty');
	const warning = item.querySelector('.rm-crawl-text-warning');
	if (!content || !empty || !warning) return;

	content.textContent = text;
	content.classList.toggle('d-none', !text);
	empty.classList.toggle('d-none', !!text);
	warning.classList.toggle('d-none', page.index_complete !== false);
}

async function rmToggleUrlCrawlText(item, page) {
	const button = item.querySelector('.rm-crawl-text-btn');
	if (!button) return;
	if (button.getAttribute('aria-expanded') === 'true') {
		rmSetUrlCrawlItemExpanded(item, false);
		return;
	}

	const requestSeq = ++rmUrlPageTextRequestSeq;
	const urlId = rmCurrentId;
	rmCollapseUrlCrawlItems(item);
	const cached = rmUrlPageTextCache.get(page.id);
	if (cached) {
		rmRenderUrlCrawlText(item, cached);
		rmSetUrlCrawlItemExpanded(item, true);
		return;
	}

	rmSetUrlCrawlItemLoading(item, true);
	try {
		const res = await api('GET', `/urls/${urlId}/pages/${encodeURIComponent(page.id)}`);
		const indexedPage = res.page || res;
		rmUrlPageTextCache.set(page.id, indexedPage);
		if (requestSeq !== rmUrlPageTextRequestSeq || rmCurrentType !== 'urls' || rmCurrentId !== urlId || !item.isConnected) return;
		rmRenderUrlCrawlText(item, indexedPage);
		rmSetUrlCrawlItemExpanded(item, true);
	} catch (err) {
		if (requestSeq === rmUrlPageTextRequestSeq && rmCurrentType === 'urls' && rmCurrentId === urlId) {
			showError('Could not load indexed text: ' + (err.message || 'Unknown error'));
		}
	} finally {
		rmSetUrlCrawlItemLoading(item, false);
	}
}

function rmCreateUrlCrawlItem(page) {
	const template = document.getElementById('rm-url-crawl-item-template');
	if (!template?.content?.firstElementChild) return null;
	const item = template.content.firstElementChild.cloneNode(true);
	const link = item.querySelector('.rm-crawl-link');
	const title = item.querySelector('.rm-crawl-title');
	const url = item.querySelector('.rm-crawl-url');
	const button = item.querySelector('.rm-crawl-text-btn');
	const panel = item.querySelector('.rm-crawl-text-panel');
	const panelId = `rm-url-crawl-text-${++rmUrlCrawlItemCounter}`;

	item.dataset.pageId = page.id || '';
	link.href = /^https?:\/\//i.test(page.url || '') ? page.url : '#';
	title.textContent = page.title || page.url || 'Untitled page';
	url.textContent = page.url || '';
	panel.id = panelId;
	button.setAttribute('aria-controls', panelId);
	button.addEventListener('click', () => rmToggleUrlCrawlText(item, page));
	return item;
}

function rmSetUrlPagesState({ visible, metaText, pages = [], append = false, showLoadMore = false, loadingMore = false }) {
	const wrap = document.getElementById('rm-url-crawl-wrap');
	const meta = document.getElementById('rm-url-crawl-meta');
	const list = document.getElementById('rm-url-crawl-list');
	const loadMoreBtn = document.getElementById('rm-url-crawl-load-more-btn');
	if (!list || !loadMoreBtn) return;

	if (wrap) wrap.classList.toggle('d-none', !visible);
	if (meta) meta.textContent = metaText || '';
	if (!append) list.innerHTML = '';

	for (const page of pages) {
		const item = rmCreateUrlCrawlItem(page);
		if (item) list.appendChild(item);
	}

	loadMoreBtn.classList.toggle('d-none', !visible || !showLoadMore);
	loadMoreBtn.disabled = !!loadingMore;
	loadMoreBtn.textContent = loadingMore ? 'Loading...' : 'Load more';
	rmSetUrlPagesTabCount(rmUrlPagesTotal || 0);
	rmSetUrlCrawlActionState();
}

function rmSetUrlPagesTabVisibility(crawlEnabled = rmUrlCrawlEnabled) {
	const tabEl = document.getElementById('rm-url-tab-pages');
	if (!tabEl) return;

	tabEl.classList.toggle('d-none', !crawlEnabled);
	if (!crawlEnabled && tabEl.classList.contains('active')) {
		rmShowUrlDetails();
	}
}

function rmSetUrlPagesTabCount(count) {
	const countEl = document.getElementById('rm-url-tab-pages-count');
	rmSetUrlPagesTabVisibility();
	if (!countEl) {
		return;
	}
	countEl.textContent = String(Math.max(0, count || 0));
}

async function rmHandleUrlCrawlChange(event) {
	const input = event.target;
	const openSeq = rmModalSeq;
	const crawlEnabled = input.checked;
	const needsDisableConfirmation = !!rmCurrentId && rmSavedDraft?.crawl_enabled && !crawlEnabled && !rmUrlCrawlDisableConfirmed;

	if (needsDisableConfirmation) {
		rmMutationPending = true;
		rmSetMutationControls();
		let confirmed = false;
		try {
			confirmed = await confirmAction('Stop Crawling?', 'This will stop crawling this URL and remove all indexed crawled pages when you save.');
		} catch {
			if (openSeq === rmModalSeq) showError('Could not confirm the crawl change. Try again.');
		} finally {
			if (openSeq === rmModalSeq) {
				rmMutationPending = false;
				rmSetMutationControls();
			}
		}
		if (openSeq !== rmModalSeq) return;
		if (!confirmed) {
			input.checked = true;
			rmUrlCrawlEnabled = true;
			rmSetUrlPagesTabVisibility();
			rmSetUrlCrawlActionState();
			return;
		}
		rmUrlCrawlDisableConfirmed = true;
	}

	if (crawlEnabled) {
		rmUrlCrawlDisableConfirmed = false;
	}

	rmUrlCrawlEnabled = crawlEnabled;
	rmSetUrlPagesTabVisibility();
	rmSetUrlCrawlActionState();
}

function rmGetUrlPagesMetaText() {
	if (!rmUrlPagesTotal) {
		if (!rmUrlCrawlEnabled) {
			return 'No unique crawled pages indexed yet. Enable URL path crawling and save this URL to index pages under its path.';
		}
		return 'No unique crawled pages indexed yet. Crawling runs in the background after save, so new pages may appear shortly.';
	}
	if (rmUrlPagesLoaded < rmUrlPagesTotal) {
		return `Indexed unique pages: ${rmUrlPagesTotal}`;
	}
	return `Indexed unique pages: ${rmUrlPagesTotal}`;
}

async function rmLoadUrlPages(urlId, { append = false } = {}) {
	const requestSeq = ++rmUrlPagesRequestSeq;
	const nextPage = append ? (rmUrlPagesPage + 1) : 1;

	if (!append) {
		rmUrlPageTextRequestSeq++;
		rmUrlPageTextCache.clear();
		rmUrlCrawlItemCounter = 0;
		rmUrlPagesPage = 1;
		rmUrlPagesTotal = 0;
		rmUrlPagesLoaded = 0;
		rmSetUrlPagesState({ visible: true, metaText: 'Loading crawled pages...' });
	} else {
		rmSetUrlPagesState({
			visible: true,
			metaText: rmGetUrlPagesMetaText(),
			append: true,
			showLoadMore: rmUrlPagesLoaded < rmUrlPagesTotal,
			loadingMore: true,
		});
	}

	try {
		const res = await api('GET', `/urls/${urlId}/pages?limit=${rmUrlPagesPerPage}&page=${nextPage}`);
		if (requestSeq !== rmUrlPagesRequestSeq || rmCurrentType !== 'urls' || rmCurrentId !== urlId) return;

		const pages = res.pages || [];
		const count = typeof res.count === 'number' ? res.count : pages.length;
		if (!append) {
			rmUrlPagesTotal = count;
			rmUrlPagesLoaded = 0;
			rmUrlPagesPage = 0;
		}

		if (!pages.length && !append) {
			rmSetUrlPagesState({
				visible: true,
				metaText: count > 0 ? `Indexed unique pages: ${count}` : rmGetUrlPagesMetaText(),
				pages: [],
				showLoadMore: false,
			});
			return;
		}
		if (!pages.length && append) {
			rmSetUrlPagesState({
				visible: true,
				metaText: rmGetUrlPagesMetaText(),
				append: true,
				showLoadMore: false,
			});
			return;
		}

		rmUrlPagesPage = nextPage;
		rmUrlPagesLoaded += pages.length;

		rmSetUrlPagesState({
			visible: true,
			metaText: rmGetUrlPagesMetaText(),
			pages,
			append,
			showLoadMore: rmUrlPagesLoaded < rmUrlPagesTotal,
		});
	} catch {
		if (requestSeq !== rmUrlPagesRequestSeq || rmCurrentType !== 'urls' || rmCurrentId !== urlId) return;
		rmSetUrlPagesState({
			visible: true,
			metaText: append ? 'Could not load more crawled pages.' : 'Could not load crawled pages.',
			append: true,
			showLoadMore: append && rmUrlPagesLoaded < rmUrlPagesTotal,
		});
	}
}

function rmLinksFromResponse(itemId, links = []) {
	return links.map((link) => {
		const outgoing = link.source_id === itemId;
		return { id: outgoing ? link.target_id : link.source_id, _type: outgoing ? link.target_type : link.source_type, link_id: link._id };
	});
}

async function rmResolveLinkTitles(openSeq, links) {
	if (!links.length) return;
	try {
		const { items } = await api('POST', '/resolve', { ids: [...new Set(links.map((link) => link.id))] });
		if (openSeq !== rmModalSeq) return;
		const titles = new Map(items.map((item) => [item.id, item.title]));
		for (const link of rmSelectedLinks) {
			if (titles.has(link.id) && !link.title) link.title = titles.get(link.id);
		}
		rmRenderLinkTags();
	} catch {
		// The saved links remain editable even when titles are unavailable.
	}
}

function rmFormatTags(tags) {
	return (tags || []).map((tag) => /[,"\r\n]/.test(tag) ? JSON.stringify(tag) : tag).join(', ');
}

function rmReadTags(value) {
	return [...value.matchAll(/\s*("(?:[^"\\]|\\.)*"|[^,]*)\s*(?:,|$)/g)].map((match) => {
		const tag = match[1].trim();
		if (!tag.startsWith('"') || !tag.endsWith('"')) return tag;
		try { return JSON.parse(tag); } catch { return tag; }
	}).filter(Boolean);
}

function rmPopulate(type, record) {
	rmRenderLinkTags();

	if (type === 'notes') {
		const panel = document.getElementById('result-modal-note');
		panel.classList.remove('d-none');
		rmShowRecordSection(type, 'info');
		document.getElementById('rm-note-title').value = record.title || '';
		document.getElementById('rm-note-tags').value = rmFormatTags(record.tags);
		rmContent = record.content || '';
		rmTextContent = record.text_content || '';
		rmIsObsidianSynced = Boolean(record.obsidian_source?.file_id);
		rmObsidianConnectionId = record.obsidian_source?.connection_id || '';
		rmMarkdownContent = record.markdown_content || '';
		document.getElementById('rm-note-title').readOnly = rmIsObsidianSynced;
		document.getElementById('rm-note-tags').readOnly = rmIsObsidianSynced;
		document.getElementById('rm-note-markdown').value = rmMarkdownContent;
		rmShowNotePreview();
	} else if (type === 'memory') {
		const panel = document.getElementById('result-modal-memory');
		panel.classList.remove('d-none');
		rmShowRecordSection(type, 'info');
		document.getElementById('rm-memory-title').value = record.title || '';
		document.getElementById('rm-memory-tags').value = rmFormatTags(record.tags);
		document.getElementById('rm-memory-source').value = record.source || '';
		rmContent = record.content || '';
		rmTextContent = record.text_content || record.content || '';
		rmIsObsidianSynced = Boolean(record.obsidian_source?.file_id);
		rmObsidianConnectionId = record.obsidian_source?.connection_id || '';
		rmMarkdownContent = record.markdown_content || '';
		document.getElementById('rm-memory-title').readOnly = rmIsObsidianSynced;
		document.getElementById('rm-memory-tags').readOnly = rmIsObsidianSynced;
		document.getElementById('rm-memory-source').readOnly = rmIsObsidianSynced;
		document.getElementById('rm-memory-markdown').value = rmMarkdownContent;
		rmShowMemoryPreview();
	} else if (type === 'urls') {
		const panel = document.getElementById('result-modal-url');
		panel.classList.remove('d-none');
		rmShowUrlDetails();
		const urlInput = document.getElementById('rm-url-input');
		urlInput.value = record.url || '';
		urlInput.readOnly = !!rmCurrentId && !!record.url;
		rmSetUrlVisitLink(record.url);
		document.getElementById('rm-url-title').value = record.title || '';
		document.getElementById('rm-url-description').value = record.description || '';
		document.getElementById('rm-url-crawl').checked = !!record.crawl_enabled;
		rmUrlCrawlEnabled = !!record.crawl_enabled;
		rmUrlCrawlDisableConfirmed = false;
		rmSetUrlParsedText(record);
		rmSetUrlPagesTabVisibility();
		rmSetUrlCrawlActionState();

		const ogWrap = document.getElementById('rm-url-og-wrap');
		const ogImg = document.getElementById('rm-url-og-image');
		ogWrap.classList.add('d-none');
		const previewSrc = record.screenshot_url || record.og_image;
		if (previewSrc) {
			ogImg.src = previewSrc;
			ogWrap.classList.remove('d-none');
		}

		if (record._id) {
			rmLoadUrlPages(record._id);
		} else {
			rmSetUrlPagesState({ visible: false, metaText: '', pages: [] });
		}
	}
	rmApplyDemoReadOnly();
}

// ── Note preview/edit tabs ───────────────────────────────────────

function rmSanitizePreviewHtml(html) {
	const template = document.createElement('template');
	template.innerHTML = String(html || '');
	template.content.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach((element) => element.remove());
	template.content.querySelectorAll('*').forEach((element) => {
		for (const attribute of [...element.attributes]) {
			const name = attribute.name.toLowerCase();
			const value = attribute.value.trim();
			if (name.startsWith('on') || name === 'style') element.removeAttribute(attribute.name);
			if ((name === 'href' || name === 'src') && !/^(?:https?:|mailto:|\/|#)/i.test(value)) element.removeAttribute(attribute.name);
		}
	});
	return template.innerHTML;
}

function rmRenderPreview(textContent, htmlContent, preferHtml = false) {
	if (!textContent && !htmlContent) return '<p class="text-muted">No content</p>';
	if (preferHtml && htmlContent) return rmSanitizePreviewHtml(htmlContent);
	if (textContent && window.marked) return rmSanitizePreviewHtml(window.marked.parse(textContent));
	return rmSanitizePreviewHtml(htmlContent || `<pre>${escapeHtml(textContent)}</pre>`);
}

function rmShowRecordSection(type, activeSection) {
	const prefix = type === 'notes' ? 'note' : type === 'memory' ? 'memory' : '';
	if (!prefix) return;
	for (const section of ['info', 'related']) {
		const active = section === activeSection;
		const tab = document.getElementById(`rm-${prefix}-section-tab-${section}`);
		tab?.classList.toggle('active', active);
		tab?.setAttribute('aria-selected', String(active));
		document.getElementById(`rm-${prefix}-section-${section}`)?.classList.toggle('d-none', !active);
	}
}

function rmCanonicalMarkdownBody() {
	if (!rmMarkdownContent.startsWith('---')) return rmMarkdownContent;
	return rmMarkdownContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

async function rmRenderObsidianPreview(element) {
	const openSeq = rmModalSeq;
	const previewSeq = ++rmPreviewSeq;
	let markdown = rmCanonicalMarkdownBody();
	const references = [];
	for (const match of markdown.matchAll(/!?\[\[([^\]]+)\]\]/g)) references.push(match[1].split('|')[0].split('#')[0].trim());
	for (const match of markdown.matchAll(/!?\[[^\]]*\]\((?!https?:|data:|\/)([^)]+)\)/g)) references.push(match[1].split('#')[0].trim());
	if (rmObsidianConnectionId && references.length) {
		try {
			const result = await api('POST', `/obsidian/connections/${rmObsidianConnectionId}/resolve`, { paths: [...new Set(references)] });
			const resolved = new Map((result.files || []).map((file) => [file.input, file]));
			markdown = markdown.replace(/(!?)\[\[([^\]]+)\]\]/g, function (_match, embed, value) {
				const pieces = value.split('|');
				const target = pieces[0].split('#')[0].trim();
				const label = pieces[1] || target.split('/').pop();
				const file = resolved.get(target);
				if (!file) return _match;
				if (embed && String(file.mime_type || '').startsWith('image/')) return `![${label}](${file.download_url})`;
				const href = file.note_id ? `/notes?open=${file.note_id}` : file.memory_id ? `/memories?open=${file.memory_id}` : file.download_url;
				return `[${label}](${href})`;
			});
			markdown = markdown.replace(/(!?)\[([^\]]*)\]\((?!https?:|data:|\/)([^)]+)\)/g, function (_match, embed, label, targetValue) {
				const target = targetValue.split('#')[0].trim();
				const file = resolved.get(target);
				if (!file) return _match;
				return `${embed ? '!' : ''}[${label}](${file.download_url})`;
			});
		} catch {
			// Keep unresolved Obsidian syntax visible when link lookup is unavailable.
		}
	}
	if (openSeq === rmModalSeq && previewSeq === rmPreviewSeq) element.innerHTML = rmRenderPreview(markdown, '');
}

function rmShowNotePreview() {
	if (rmIsObsidianSynced) rmMarkdownContent = document.getElementById('rm-note-markdown')?.value || '';
	document.getElementById('rm-note-tab-preview').classList.add('active');
	document.getElementById('rm-note-tab-edit').classList.remove('active');
	document.getElementById('rm-note-preview').classList.remove('d-none');
	document.getElementById('rm-note-editor').classList.add('d-none');
	document.getElementById('rm-note-markdown-wrap').classList.add('d-none');
	const preview = document.getElementById('rm-note-preview');
	if (rmIsObsidianSynced) void rmRenderObsidianPreview(preview);
	else preview.innerHTML = rmRenderPreview(rmTextContent, rmContent, true);
}

function rmShowNoteEdit() {
	document.getElementById('rm-note-tab-preview').classList.remove('active');
	document.getElementById('rm-note-tab-edit').classList.add('active');
	document.getElementById('rm-note-preview').classList.add('d-none');
	document.getElementById('rm-note-editor').classList.toggle('d-none', rmIsObsidianSynced);
	document.getElementById('rm-note-markdown-wrap').classList.toggle('d-none', !rmIsObsidianSynced);
	if (!rmIsObsidianSynced && !rmEditor) rmInitEditor('rm-note-editor', rmContent || rmPlainTextEditorHtml(rmTextContent));
}

function rmShowMemoryPreview() {
	if (rmIsObsidianSynced) rmMarkdownContent = document.getElementById('rm-memory-markdown')?.value || '';
	document.getElementById('rm-memory-tab-preview').classList.add('active');
	document.getElementById('rm-memory-tab-edit').classList.remove('active');
	document.getElementById('rm-memory-preview').classList.remove('d-none');
	document.getElementById('rm-memory-editor').classList.add('d-none');
	document.getElementById('rm-memory-markdown-wrap').classList.add('d-none');
	const preview = document.getElementById('rm-memory-preview');
	if (rmIsObsidianSynced) void rmRenderObsidianPreview(preview);
	else preview.innerHTML = rmRenderPreview(rmTextContent, rmContent, Boolean(rmEditor));
}

function rmShowMemoryEdit() {
	document.getElementById('rm-memory-tab-preview').classList.remove('active');
	document.getElementById('rm-memory-tab-edit').classList.add('active');
	document.getElementById('rm-memory-preview').classList.add('d-none');
	document.getElementById('rm-memory-editor').classList.toggle('d-none', rmIsObsidianSynced);
	document.getElementById('rm-memory-markdown-wrap').classList.toggle('d-none', !rmIsObsidianSynced);
	if (!rmIsObsidianSynced && !rmEditor) rmInitEditor('rm-memory-editor', rmContent);
}

function rmShowUrlPane(activePane) {
	for (const pane of ['details', 'text', 'pages']) {
		document.getElementById(`rm-url-tab-${pane}`)?.classList.toggle('active', pane === activePane);
		document.getElementById(`rm-url-pane-${pane}`)?.classList.toggle('d-none', pane !== activePane);
	}
}

function rmShowUrlDetails() {
	rmShowUrlPane('details');
}

function rmShowUrlText() {
	rmShowUrlPane('text');
}

function rmShowUrlPages() {
	rmShowUrlPane('pages');
}

function rmSetUrlCrawlActionState() {
	const resyncBtn = document.getElementById('rm-url-resync-btn');
	const deleteBtn = document.getElementById('rm-url-delete-pages-btn');
	const canManage = rmCanMutate() && rmCurrentType === 'urls' && !!rmCurrentId;
	if (resyncBtn) resyncBtn.disabled = !canManage || !rmUrlCrawlEnabled;
	if (deleteBtn) deleteBtn.disabled = !canManage || rmUrlPagesTotal <= 0;
}

function rmSetUrlVisitLink(url) {
	const visitLink = document.getElementById('rm-url-visit-link');
	if (!visitLink) return;

	const href = (url || '').trim();
	if (/^https?:\/\//i.test(href)) {
		visitLink.href = href;
		visitLink.classList.remove('d-none');
		return;
	}

	visitLink.href = '#';
	visitLink.classList.add('d-none');
}

function rmPlainTextEditorHtml(text) {
	return text ? `<p>${escapeHtml(text).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>')}</p>` : '';
}

function rmInitEditor(containerId, content) {
	const container = document.getElementById(containerId);
	container.innerHTML = '';
	if (rmEditor) { rmEditor.destroy(); rmEditor = null; }
	if (window.StreamientEditor) {
		rmEditor = window.StreamientEditor.createEditor(container, { content, onUpdate: (editor) => { rmContent = editor.getHTML(); rmTextContent = editor.getText(); } });
	} else {
		container.innerHTML = content || '';
		container.setAttribute('contenteditable', 'true');
		const openSeq = rmModalSeq;
		container.oninput = () => {
			if (openSeq !== rmModalSeq) return;
			rmContent = container.innerHTML;
			rmTextContent = container.innerText;
		};
	}
}

function rmGetEditorContent() {
	if (rmIsObsidianSynced) {
		const id = rmCurrentType === 'notes' ? 'rm-note-markdown' : 'rm-memory-markdown';
		return { markdown_content: document.getElementById(id)?.value || '' };
	}
	// Keep the saved body until an actual editor update. Opening Edit can normalize whitespace.
	return { content: rmContent, text_content: rmTextContent };
}

// ── Link search (all item types) ─────────────────────────────────

const rmTypeIcons = { notes: 'description', memory: 'lightbulb', urls: 'link', emails: 'email' };
const rmTypeLabels = { notes: 'Note', memory: 'Memory', urls: 'URL', emails: 'Email' };

function rmGetActiveLinkContainer() {
	const panels = ['result-modal-note', 'result-modal-memory', 'result-modal-url'];
	for (const id of panels) {
		const panel = document.getElementById(id);
		if (panel && !panel.classList.contains('d-none')) {
			return {
				search: panel.querySelector('.rm-link-search'),
				tags: panel.querySelector('.rm-link-tags'),
				searchWrap: panel.querySelector('.source-search-wrap'),
				wrap: panel.querySelector('.rm-link-search')?.closest('.position-relative'),
			};
		}
	}
	return {};
}

function rmEnsureRelDropdown() {
	if (rmRelDropdown) return rmRelDropdown;
	const { searchWrap } = rmGetActiveLinkContainer();
	if (!searchWrap) return null;
	searchWrap.style.position = 'relative';
	rmRelDropdown = document.createElement('div');
	rmRelDropdown.className = 'source-dropdown list-group position-absolute w-100 rm-link-search-dropdown';
	searchWrap.appendChild(rmRelDropdown);
	return rmRelDropdown;
}

function rmHideRelDropdown() {
	if (rmRelDropdown) rmRelDropdown.style.display = 'none';
	rmRelHighlightIdx = -1;
}

function rmRenderLinkTags() {
	// Render into whichever panel is visible
	const containers = document.querySelectorAll('.rm-link-tags');
	for (const container of containers) {
		let html = rmSelectedLinks.map((r, i) => `
			<span class="badge text-bg-secondary tag-badge rounded-pill d-inline-flex align-items-center gap-1 me-1 mb-1">
				${kkIcon(rmTypeIcons[r._type] || 'link')}
				${escapeHtml(r.title || r.url || r.id)}
				<button type="button" class="btn-close btn-close-white ms-1" style="font-size:0.5rem" data-index="${i}"></button>
			</span>
		`).join('');
		if (rmTagConnections.length) {
			html += '<div class="w-100 mt-2 mb-1"><small class="text-muted">' + kkIcon('tag', 'me-1') + 'Connected via shared tags</small></div>';
			html += rmTagConnections.map(c => `
				<span class="badge text-bg-light border tag-badge rounded-pill d-inline-flex align-items-center gap-1 me-1 mb-1 rm-tag-connection" role="button" data-type="${c.type}" data-id="${c.id}" title="Shared tags: ${escapeHtml(c.shared_tags?.join(', ') || '').replaceAll('"', '&quot;')}">
					${kkIcon(rmTypeIcons[c.type] || 'link', 'text-muted')}
					<span class="text-muted">${escapeHtml(c.title || c.id)}</span>
					${kkIcon('tag', 'text-success rm-shared-tag-icon')}
				</span>
			`).join('');
		}
		container.innerHTML = html;
		container.querySelectorAll('.btn-close').forEach(btn => {
			btn.addEventListener('click', () => {
				if (!rmCanMutate()) return;
				rmSelectedLinks.splice(parseInt(btn.dataset.index), 1);
				rmRenderLinkTags();
			});
		});
		container.querySelectorAll('.rm-tag-connection').forEach(el => {
			el.addEventListener('click', () => {
				window.openItemModal(el.dataset.type, el.dataset.id);
			});
		});
	}
}

function rmFormatLinkSearchTimestamp(result) {
	const timestamp = Number(result.updated_at || result.created_at);
	if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
	return window.StreamientDateFormat?.formatLocale(timestamp * 1000, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) || '';
}

function rmCreateLinkSearchResult(result) {
	const template = document.getElementById('rm-link-result-template');
	if (!template?.content?.firstElementChild) return null;
	const button = template.content.firstElementChild.cloneNode(true);
	const title = result.title || result.subject || result.url || result.id;
	const iconName = rmTypeIcons[result._type] || 'link';
	const glyph = window.StreamientIcons?.glyphs?.[iconName] || iconName;
	const timestamp = Number(result.updated_at || result.created_at);
	const formattedTimestamp = rmFormatLinkSearchTimestamp(result);

	button.dataset.id = result.id;
	button.dataset.type = result._type;
	button.dataset.title = title;
	button.querySelector('.rm-link-result-icon').classList.add(`ti-${glyph}`);
	button.querySelector('.rm-link-result-type').textContent = rmTypeLabels[result._type] || result._type;
	button.querySelector('.rm-link-result-title').textContent = title;
	button.querySelector('.rm-link-result-project').textContent = result.project_name || 'Deleted project';

	const updatedEl = button.querySelector('.rm-link-result-updated');
	const separatorEl = button.querySelector('.rm-link-result-separator');
	if (formattedTimestamp) {
		updatedEl.dateTime = new Date(timestamp * 1000).toISOString();
		updatedEl.textContent = `Updated ${formattedTimestamp}`;
	} else {
		separatorEl.remove();
		updatedEl.remove();
	}
	return button;
}

async function rmSearchLinks(query, openSeq, searchSeq) {
	if (!rmCanMutate() || openSeq !== rmModalSeq || searchSeq !== rmRelSearchSeq) return;
	if (query.length < 3) { rmHideRelDropdown(); return; }
	let results;
	try {
		({ results } = await api('POST', '/search/all', { query }));
	} catch {
		return;
	}
	if (!rmCanMutate() || openSeq !== rmModalSeq || searchSeq !== rmRelSearchSeq) return;
	const currentId = rmCurrentId;
	const filtered = (results || []).filter(r => r.id !== currentId && !rmSelectedLinks.some(s => s.id === r.id));
	const dd = rmEnsureRelDropdown();
	if (!dd || !filtered.length) { rmHideRelDropdown(); return; }

	const resultElements = filtered.map(rmCreateLinkSearchResult).filter(Boolean);
	if (!resultElements.length) { rmHideRelDropdown(); return; }
	dd.replaceChildren(...resultElements);
	dd.style.display = 'block';

	rmRelHighlightIdx = -1;
	dd.querySelectorAll('button').forEach(btn => {
		btn.addEventListener('mousedown', (e) => {
			e.preventDefault();
			rmSelectDropdownItem(btn);
		});
	});
}

function rmSelectDropdownItem(btn) {
	if (!rmCanMutate() || rmSelectedLinks.some((link) => link.id === btn.dataset.id)) return;
	rmRelSearchSeq++;
	rmSelectedLinks.push({ id: btn.dataset.id, _type: btn.dataset.type, title: btn.dataset.title });
	rmRenderLinkTags();
	const { search } = rmGetActiveLinkContainer();
	if (search) search.value = '';
	rmHideRelDropdown();
}

function rmHighlightDropdownItem(idx) {
	if (!rmRelDropdown) return;
	const items = rmRelDropdown.querySelectorAll('button');
	items.forEach((el, i) => el.classList.toggle('active', i === idx));
	if (items[idx]) items[idx].scrollIntoView({ block: 'nearest' });
}

async function rmSyncLinks(itemId, itemType, original, selected) {
	const removed = original.filter((link) => !selected.some((item) => item.id === link.id));
	const added = selected.filter((link) => !original.some((item) => item.id === link.id));
	const results = await Promise.allSettled([
		...removed.map(async (link) => {
			try {
				await api('DELETE', `/links/${link.link_id}`);
			} catch (err) {
				if (err.error !== 'Link not found') throw err;
			}
		}),
		...added.map(async (link) => {
			try {
				const response = await api('POST', '/links', { source_id: itemId, source_type: itemType, target_id: link.id, target_type: link._type });
				return { ...link, link_id: response.link._id };
			} catch (err) {
				if (err.error !== 'Link already exists') throw err;
				const { links } = await api('GET', `/links/${itemId}`);
				const existing = rmLinksFromResponse(itemId, links).find((item) => item.id === link.id);
				if (!existing) throw err;
				return { ...link, link_id: existing.link_id };
			}
		}),
	]);
	const deleted = new Set(removed.filter((_link, index) => results[index].status === 'fulfilled').map((link) => link.link_id));
	const baseline = original.filter((link) => !deleted.has(link.link_id));
	for (const result of results.slice(removed.length)) {
		if (result.status === 'fulfilled') baseline.push(result.value);
	}
	return { baseline, failures: results.filter((result) => result.status === 'rejected').length };
}

// ── Cleanup ──────────────────────────────────────────────────────

function rmCleanup() {
	rmModalSeq++;
	rmRecordReady = false;
	rmExpectedUpdatedAt = null;
	rmSavedDraft = null;
	rmMutationPending = false;
	clearTimeout(rmRelDebounce);
	rmUrlPagesRequestSeq++;
	rmUrlPageTextRequestSeq++;
	rmUrlPagesPage = 1;
	rmUrlPagesTotal = 0;
	rmUrlPagesLoaded = 0;
	rmUrlCrawlEnabled = false;
	rmUrlCrawlDisableConfirmed = false;
	rmUrlPageTextCache.clear();
	rmUrlCrawlItemCounter = 0;
	rmSetUrlPagesTabVisibility(false);
	rmSetUrlPagesState({ visible: false, metaText: '', pages: [] });
	rmSetUrlCrawlActionState();
	rmResetEmailView();
	if (rmEditor) { rmEditor.destroy(); rmEditor = null; }
	rmCurrentId = null;
	rmCurrentType = null;
	rmSetUrlParsedText({});
	rmContent = '';
	rmTextContent = '';
	rmMarkdownContent = '';
	rmIsObsidianSynced = false;
	rmObsidianConnectionId = '';
	rmSelectedLinks = [];
	rmOriginalLinks = [];
	rmTagConnections = [];
	rmRenderLinkTags();
	if (rmRelDropdown) { rmRelDropdown.remove(); rmRelDropdown = null; }
	document.querySelectorAll('.rm-link-search').forEach((input) => { input.value = ''; });
	// Reset loading + form panels so modal is clean for next open
	const loadingEl = document.getElementById('result-modal-loading');
	if (loadingEl) {
		loadingEl.classList.add('d-none');
		loadingEl.innerHTML = '<div class="spinner-border spinner-border-sm"></div> Loading...';
	}
	document.getElementById('result-modal-note')?.classList.add('d-none');
	document.getElementById('result-modal-memory')?.classList.add('d-none');
	document.getElementById('result-modal-url')?.classList.add('d-none');
	document.getElementById('result-modal-email')?.classList.add('d-none');
	document.getElementById('rm-note-markdown-wrap')?.classList.add('d-none');
	document.getElementById('rm-memory-markdown-wrap')?.classList.add('d-none');
	for (const id of ['rm-note-title', 'rm-note-tags', 'rm-memory-title', 'rm-memory-tags', 'rm-memory-source']) {
		const element = document.getElementById(id);
		if (element && !rmIsDemoReadOnly()) element.readOnly = false;
	}
	rmSetUrlVisitLink('');
	rmShowUrlDetails();
	rmSetMutationControls();
}

// ── Save & Delete handlers ───────────────────────────────────────

function rmReadDraft(type) {
	const value = (id) => document.getElementById(id).value.trim();
	if (type === 'urls') {
		return { url: value('rm-url-input'), title: value('rm-url-title'), description: value('rm-url-description'), crawl_enabled: document.getElementById('rm-url-crawl').checked };
	}
	const editorContent = rmGetEditorContent();
	if (rmIsObsidianSynced) return editorContent;
	const prefix = type === 'notes' ? 'note' : 'memory';
	const title = value(`rm-${prefix}-title`) || (type === 'notes' ? 'Untitled' : '');
	const tags = rmReadTags(document.getElementById(`rm-${prefix}-tags`).value);
	return { title, ...editorContent, tags, ...(type === 'memory' ? { source: value('rm-memory-source') } : {}) };
}

function initResultModalHandlers() {
	const modalEl = document.getElementById('chat-result-modal');
	if (!modalEl) return;

	// Tab clicks
	document.getElementById('rm-note-section-tab-info')?.addEventListener('click', () => rmShowRecordSection('notes', 'info'));
	document.getElementById('rm-note-section-tab-related')?.addEventListener('click', () => rmShowRecordSection('notes', 'related'));
	document.getElementById('rm-memory-section-tab-info')?.addEventListener('click', () => rmShowRecordSection('memory', 'info'));
	document.getElementById('rm-memory-section-tab-related')?.addEventListener('click', () => rmShowRecordSection('memory', 'related'));
	document.getElementById('rm-note-tab-preview')?.addEventListener('click', rmShowNotePreview);
	document.getElementById('rm-note-tab-edit')?.addEventListener('click', rmShowNoteEdit);
	document.getElementById('rm-memory-tab-preview')?.addEventListener('click', rmShowMemoryPreview);
	document.getElementById('rm-memory-tab-edit')?.addEventListener('click', rmShowMemoryEdit);
	document.getElementById('rm-url-tab-details')?.addEventListener('click', rmShowUrlDetails);
	document.getElementById('rm-url-tab-text')?.addEventListener('click', rmShowUrlText);
	document.getElementById('rm-url-tab-pages')?.addEventListener('click', rmShowUrlPages);
	document.getElementById('rm-url-crawl')?.addEventListener('change', rmHandleUrlCrawlChange);
	document.getElementById('rm-url-input')?.addEventListener('input', (e) => rmSetUrlVisitLink(e.target.value));
	document.getElementById('rm-email-tab-details')?.addEventListener('click', rmShowEmailDetails);
	document.getElementById('rm-email-tab-body')?.addEventListener('click', rmShowEmailBody);
	document.getElementById('rm-email-html-btn')?.addEventListener('click', () => rmSetEmailBodyMode('html'));
	document.getElementById('rm-email-text-btn')?.addEventListener('click', () => rmSetEmailBodyMode('text'));
	document.getElementById('rm-email-dark-btn')?.addEventListener('click', () => rmSetEmailThemeMode('dark'));
	document.getElementById('rm-email-original-btn')?.addEventListener('click', () => rmSetEmailThemeMode('original'));
	document.getElementById('rm-email-load-images-btn')?.addEventListener('click', () => {
		rmEmailRemoteImagesLoaded = true;
		rmRenderEmailBody();
	});
	document.getElementById('rm-url-crawl-load-more-btn')?.addEventListener('click', () => {
		if (rmCurrentType !== 'urls' || !rmCurrentId) return;
		rmLoadUrlPages(rmCurrentId, { append: true });
	});
	document.getElementById('rm-url-resync-btn')?.addEventListener('click', async () => {
		if (!rmCanMutate() || rmCurrentType !== 'urls' || !rmCurrentId || !rmUrlCrawlEnabled) return;
		const openSeq = rmModalSeq;
		const id = rmCurrentId;
		rmMutationPending = true;
		rmSetMutationControls();
		try {
			await api('POST', `/urls/${id}/resync`);
			if (openSeq === rmModalSeq) showSuccess('URL resync started');
		} catch (err) {
			if (openSeq === rmModalSeq) showError('Resync failed: ' + (err.message || 'Unknown error'));
		} finally {
			if (openSeq === rmModalSeq) {
				rmMutationPending = false;
				rmSetMutationControls();
			}
		}
	});
	document.getElementById('rm-url-delete-pages-btn')?.addEventListener('click', async () => {
		if (!rmCanMutate() || rmCurrentType !== 'urls' || !rmCurrentId) return;
		const openSeq = rmModalSeq;
		const id = rmCurrentId;
		rmMutationPending = true;
		rmSetMutationControls();
		try {
			const confirmed = await confirmAction('Delete Crawled Pages', 'This will remove indexed crawled pages for this URL.');
			if (!confirmed || openSeq !== rmModalSeq) return;
			const res = await api('DELETE', `/urls/${id}/pages`);
			if (openSeq !== rmModalSeq) return;
			showSuccess(res?.message || 'Crawled pages deleted');
			rmLoadUrlPages(id);
		} catch (err) {
			if (openSeq === rmModalSeq) showError('Delete failed: ' + (err.message || 'Unknown error'));
		} finally {
			if (openSeq === rmModalSeq) {
				rmMutationPending = false;
				rmSetMutationControls();
			}
		}
	});
	// Link search (all item types)
	document.querySelectorAll('.rm-link-search').forEach(input => {
		input.addEventListener('input', () => {
			clearTimeout(rmRelDebounce);
			rmHideRelDropdown();
			const openSeq = rmModalSeq;
			const searchSeq = ++rmRelSearchSeq;
			const query = input.value.trim();
			rmRelDebounce = setTimeout(() => rmSearchLinks(query, openSeq, searchSeq), 150);
		});
		input.addEventListener('blur', () => {
			const openSeq = rmModalSeq;
			const searchSeq = ++rmRelSearchSeq;
			setTimeout(() => {
				if (openSeq === rmModalSeq && searchSeq === rmRelSearchSeq) rmHideRelDropdown();
			}, 150);
		});
		input.addEventListener('keydown', (e) => {
			if (!rmRelDropdown || rmRelDropdown.style.display === 'none') return;
			const items = rmRelDropdown.querySelectorAll('button');
			if (!items.length) return;
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				rmRelHighlightIdx = Math.min(rmRelHighlightIdx + 1, items.length - 1);
				rmHighlightDropdownItem(rmRelHighlightIdx);
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				rmRelHighlightIdx = Math.max(rmRelHighlightIdx - 1, 0);
				rmHighlightDropdownItem(rmRelHighlightIdx);
			} else if (e.key === 'Enter') {
				e.preventDefault();
				if (rmRelHighlightIdx >= 0 && items[rmRelHighlightIdx]) {
					rmSelectDropdownItem(items[rmRelHighlightIdx]);
				}
			} else if (e.key === 'Escape') {
				rmHideRelDropdown();
			}
		});
	});

	// Save (create or update)
	document.getElementById('rm-save-btn')?.addEventListener('click', async () => {
		const type = rmCurrentType;
		const endpoint = rmRecordEndpoints[type];
		if (!rmCanMutate() || !endpoint) return;

		const openSeq = rmModalSeq;
		let id = rmCurrentId;
		const isCreate = !id;
		const expectedUpdatedAt = rmExpectedUpdatedAt;
		const original = rmOriginalLinks.map((link) => ({ ...link }));
		const selected = rmSelectedLinks.map((link) => ({ ...link }));
		const draft = rmReadDraft(type);
		if (type === 'memory' && !rmIsObsidianSynced && !draft.title) return showError('Title is required');
		if (type === 'urls' && !draft.url) return showError('URL is required');

		rmMutationPending = true;
		rmSetMutationControls();
		try {
			let record;
			if (isCreate) {
				const response = await api('POST', `/${endpoint}`, { ...draft, project: window.currentProjectId });
				if (type === 'urls' && response.duplicate) {
					if (openSeq === rmModalSeq) showError('This URL is already saved. Open the existing URL to edit it or add related items.');
					return;
				}
				record = response[rmRecordFields[type]];
				id = record._id;
			} else if (JSON.stringify(draft) !== JSON.stringify(rmSavedDraft)) {
				const changes = type === 'urls' ? Object.fromEntries(Object.entries(draft).filter(([field, value]) => value !== rmSavedDraft[field])) : draft;
				const response = await api('PUT', `/${endpoint}/${id}`, { ...changes, expected_updated_at: expectedUpdatedAt });
				record = response[rmRecordFields[type]];
			}
			if (record && openSeq === rmModalSeq) {
				rmCurrentId = id;
				rmExpectedUpdatedAt = record.updatedAt;
				rmSavedDraft = draft;
				if (type === 'urls') {
					document.getElementById('rm-url-input').readOnly = true;
					rmUrlCrawlDisableConfirmed = false;
				}
			}
			if (record) {
				window.dispatchEvent(new CustomEvent('item-modal-saved', { detail: { type, id, ...(type === 'urls' ? { url: record } : {}) } }));
			}

			const { baseline, failures } = await rmSyncLinks(id, type, original, selected);
			if (openSeq !== rmModalSeq) return;
			rmOriginalLinks = baseline;
			if (failures) {
				showError('Some related links could not be saved. Select Save to retry those changes.');
				return;
			}
			showSuccess(isCreate ? 'Created' : 'Saved');
			BsModal.getInstance(modalEl)?.hide();
		} catch (err) {
			if (openSeq !== rmModalSeq) return;
			if (err.code === 'stale_record' || err.code === 'projection_changed') {
				showError('This record changed while you were editing. Copy your draft before reopening the record.');
			} else {
				showError('Save failed: ' + (err.message || 'Unknown error'));
			}
		} finally {
			if (openSeq === rmModalSeq) {
				rmMutationPending = false;
				rmSetMutationControls();
			}
		}
	});

	// Delete
	document.getElementById('rm-delete-btn')?.addEventListener('click', async () => {
		const type = rmCurrentType;
		const id = rmCurrentId;
		const endpoint = rmRecordEndpoints[type];
		if (!rmCanMutate() || !id || !endpoint) return;

		const openSeq = rmModalSeq;
		const expectedUpdatedAt = rmExpectedUpdatedAt;
		rmMutationPending = true;
		rmSetMutationControls();
		try {
			await api('DELETE', `/${endpoint}/${id}/guarded?expected_updated_at=${encodeURIComponent(expectedUpdatedAt)}`);
			window.dispatchEvent(new CustomEvent('item-modal-deleted', { detail: { type, id } }));
			if (openSeq !== rmModalSeq) return;
			showSuccess('Moved to trash');
			BsModal.getInstance(modalEl)?.hide();
		} catch (err) {
			if (openSeq === rmModalSeq) showError('Delete failed: ' + (err.message || 'Unknown error'));
		} finally {
			if (openSeq === rmModalSeq) {
				rmMutationPending = false;
				rmSetMutationControls();
			}
		}
	});

	let closingSeq;
	modalEl.addEventListener('hide.bs.modal', () => {
		closingSeq = ++rmModalSeq;
		rmRecordReady = false;
		rmSetMutationControls();
	});
	modalEl.addEventListener('hidden.bs.modal', () => {
		if (closingSeq === rmModalSeq) rmCleanup();
		rmCleanupModalBackdrops();
		if (closingSeq !== rmModalSeq && rmCurrentType) rmShowModal(modalEl);
	});

}

// Expose globally so page scripts can use it
window.openItemModal = openItemModal;
window.openResultModal = openResultModal;
window.initResultModalHandlers = initResultModalHandlers;
window.dismissChatResults = dismissChatResults;

function escapeHtml(str) {
	const div = document.createElement('div');
	div.textContent = str;
	return div.innerHTML;
}

function typeBadgeClass(type) {
	switch (type) {
		case 'notes': return 'st-result-type-notes';
		case 'memory': return 'st-result-type-memory';
		case 'urls': return 'st-result-type-urls';
		case 'emails': return 'st-result-type-emails';
		case 'pages': return 'st-result-type-pages';
		default: return 'st-result-type-default';
	}
}

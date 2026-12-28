(function () {
	const endpoint = '/memory-health';
	let active;
	let nextRequest = 0;
	const sidebarRequests = new WeakMap();
	const sidebarTimers = new WeakMap();

	function sidebarCount(projectId) {
		return document.querySelector(`#project-list [data-id="${CSS.escape(projectId)}"] [data-memory-health-count]`);
	}

	async function fetchHealth(path, projectId, options = {}) {
		const { body, query, signal } = options;
		const search = new URLSearchParams({ project_id: projectId, ...query });
		const response = await fetch((body ? API : '/ajax') + endpoint + path + '?' + search, demoFetchOptions({
			method: body ? 'POST' : 'GET',
			headers: body ? { 'Content-Type': 'application/json', 'X-Memory-Health-Fragment': '1' } : undefined,
			body: body && JSON.stringify({ ...body, project_id: projectId }),
			signal,
		}));
		if (handleDemoExpiredResponse(response)) return;
		if (response.status === 401 || isLoginRedirect(response)) return redirectToLogin();
		const data = await response.json().catch(() => null);
		if (!response.ok || !data) throw Object.assign(new Error(data?.error || 'Could not load Memory Health.'), { status: response.status, code: data?.code });
		return data;
	}

	function updateSidebar(projectId, counts, request) {
		const badge = sidebarCount(projectId);
		if (!counts || !badge || request < (sidebarRequests.get(badge) || 0)) return;
		sidebarRequests.set(badge, request);
		badge.textContent = counts.open;
	}

	function mount(root, projectId) {
		const get = (name) => root.querySelector(`[data-mh-${name}]`);
		const issues = get('issues');
		const issueNode = (id) => issues.querySelector(`[data-mh-id="${CSS.escape(id)}"]`);
		const lifecycle = new AbortController();
		const { signal } = lifecycle;
		const staleRows = new Map();
		const liveRequests = new Map();
		const revisions = new Map();
		const removedRevisions = new Map();
		const scan = get('scan');
		const typeFilter = get('type');
		const notice = get('notice');
		const resultButton = get('result');
		let status = 'open';
		let type = 'all';
		let page = 1;
		let total = 0;
		let pageSize = 20;
		let countsRequest = 0;
		let listRequest = 0;
		let loadingView = false;
		let refreshedByIssue = 0;
		let refreshTimer;
		let latestScan;
		let selection;
		let retry;

		function setCounts(counts, request) {
			updateSidebar(projectId, counts, request);
			if (!counts || request < countsRequest) return;
			countsRequest = request;
			root.querySelectorAll('[data-mh-count]').forEach((badge) => { badge.textContent = counts[badge.dataset.mhCount]; });
		}

		function setScanTime(value) {
			if (latestScan && (!value || value <= latestScan)) return;
			latestScan = value;
			const lastScan = get('last-scan');
			lastScan.textContent = value ? 'Last scan ' + StreamientDateFormat.formatDateTime(value) : 'No project scans yet';
			lastScan.hidden = false;
		}

		function setError(error, action) {
			retry = action;
			get('error-text').textContent = error.message;
			get('error').hidden = false;
		}

		function showLocked() {
			get('loading').hidden = true;
			get('error').hidden = true;
			get('toolbar').hidden = true;
			get('locked').hidden = false;
			get('last-scan').hidden = true;
			notice.hidden = true;
			for (const badge of document.querySelectorAll('[data-memory-health-count]')) badge.textContent = '';
			get('pagination').hidden = true;
			get('empty').hidden = true;
			scan.hidden = true;
			issues.replaceChildren();
		}

		function announce(message, issue) {
			get('message').textContent = message;
			resultButton.hidden = !issue || issue.status === status;
			if (!resultButton.hidden) {
				resultButton.textContent = issue.status === 'open' ? 'View open' : 'View resolved';
				resultButton.onclick = () => loadPage({ status: issue.status, page: 1, id: issue.id });
			}
			notice.hidden = false;
		}

		function expand(row, open) {
			row.querySelector('[data-mh-details]').hidden = !open;
			row.querySelector('[data-mh-toggle]').setAttribute('aria-expanded', String(open));
		}

		function updateEmpty() {
			get('empty').hidden = issues.children.length > 0;
			get('empty-title').textContent = type !== 'all' ? 'No matching issues' : status === 'open' ? 'Nothing to review' : 'No resolved issues';
			const pages = Math.max(1, Math.ceil(total / pageSize));
			get('pagination').hidden = pages === 1;
			get('page-label').textContent = `Page ${page} of ${pages}`;
			root.querySelector('[data-mh-page="-1"]').disabled = page === 1;
			root.querySelector('[data-mh-page="1"]').disabled = page >= pages;
		}

		function applyIssue(id, candidate, force = false, before = null) {
			const old = issueNode(id);
			const revision = Number(candidate?.dataset.mhRevision);
			const previous = revisions.get(id) || 0;
			if (candidate && (revision < previous || revision <= (removedRevisions.get(id) || 0))) return old;
			if (old && candidate && Number(old.dataset.mhRevision) === revision && !force) return old;
			if (candidate) revisions.set(id, revision);
			const activeForm = old?.querySelector('[data-mh-form]:not([hidden])');
			if (activeForm && candidate && !force) {
				staleRows.set(id, candidate);
				old.querySelector('[data-mh-stale]').hidden = false;
				activeForm.querySelector('[data-mh-confirm]').disabled = true;
				return old;
			}
			staleRows.delete(id);
			const focused = old?.contains(document.activeElement);
			if (!candidate || candidate.dataset.mhStatusOf !== status || (type !== 'all' && candidate.dataset.mhTypeOf !== type)) {
				const next = old?.nextElementSibling || old?.previousElementSibling;
				old?.remove();
				if (focused) (next?.querySelector('[data-mh-toggle]') || root.querySelector(`[data-mh-status="${status}"]`)).focus({ preventScroll: true });
				return null;
			}
			if (old) {
				expand(candidate, !old.querySelector('[data-mh-details]').hidden);
				const detailSelector = 'details[data-mh-source], details[data-mh-history], details[data-mh-more]';
				const oldDetails = [...old.querySelectorAll(detailSelector)];
				candidate.querySelectorAll(detailSelector).forEach((detail, index) => { detail.open = Boolean(oldDetails[index]?.open); });
				old.replaceWith(candidate);
			} else {
				issues.insertBefore(candidate, before);
			}
			StreamientDateFormat.refresh(candidate);
			if (focused) candidate.querySelector('[data-mh-toggle]').focus({ preventScroll: true });
			return candidate;
		}

		function reconcileRows(html, changingView) {
			const template = document.createElement('template');
			template.innerHTML = html;
			const rows = [...template.content.children];
			const ids = new Set(rows.map((row) => row.dataset.mhId));
			for (const row of [...issues.children]) {
				const id = row.dataset.mhId;
				if (changingView || !ids.has(id)) {
					if (!changingView && staleRows.has(id)) continue;
					applyIssue(id, null);
				}
			}
			let before = issues.firstElementChild;
			for (const row of rows) {
				const item = applyIssue(row.dataset.mhId, row, false, before);
				if (item) before = item.nextElementSibling;
			}
		}

		async function loadPage({ status: nextStatus = status, type: nextType = type, page: nextPage = page, id, quiet = false } = {}) {
			if (quiet && loadingView) return;
			const request = ++nextRequest;
			listRequest = request;
			loadingView = !quiet;
			get('error').hidden = true;
			if (!quiet) get('loading').hidden = false;
			try {
				const data = await fetchHealth('', projectId, { query: { status: nextStatus, type: nextType, page: nextPage }, signal });
				if (!data || signal.aborted || request !== listRequest) return;
				if (request < refreshedByIssue) return loadPage({ status: nextStatus, type: nextType, page: nextPage, id, quiet });
				const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
				if (nextPage > lastPage) return loadPage({ status: nextStatus, type: nextType, page: lastPage, id, quiet });
				const changingView = status !== nextStatus || type !== nextType || page !== nextPage;
				status = nextStatus;
				type = nextType;
				page = data.page;
				total = data.total;
				pageSize = data.pageSize;
				if (changingView) {
					selection = undefined;
					notice.hidden = true;
				}
				setCounts(data.counts, request);
				setScanTime(data.lastScan);
				get('toolbar').hidden = false;
				scan.hidden = !data.canResolve;
				typeFilter.value = type;
				root.querySelectorAll('[data-mh-status]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mhStatus === status)));
				reconcileRows(data.html, changingView);
				const expanded = id ? issueNode(id) : selection === undefined ? issues.firstElementChild : null;
				if (expanded) {
					if (id && selection) {
						const selectedRow = issueNode(selection);
						if (selectedRow && selectedRow !== expanded) expand(selectedRow, false);
					}
					expand(expanded, true);
					selection = expanded.dataset.mhId;
					if (id) expanded.querySelector('[data-mh-toggle]').focus({ preventScroll: true });
				}
				updateEmpty();
			} catch (error) {
				if (signal.aborted || request !== listRequest) return;
				if (error.code === 'pro_required') return showLocked();
				typeFilter.value = type;
				setError(error, () => loadPage({ status: nextStatus, type: nextType, page: nextPage, id, quiet }));
			} finally {
				if (request === listRequest) {
					loadingView = false;
					get('loading').hidden = true;
				}
			}
		}

		function reconcilePage() {
			clearTimeout(refreshTimer);
			refreshTimer = setTimeout(() => loadPage({ quiet: true }), 150);
		}

		function applyResult(id, data, request, force = false) {
			if (!data || signal.aborted) return;
			const savedRevision = revisions.get(id) || 0;
			if (data.issue.revision < savedRevision || data.issue.revision <= (removedRevisions.get(id) || 0)) return;
			setCounts(data.counts, request);
			if (!force && data.issue.revision === savedRevision) return;
			refreshedByIssue = Math.max(refreshedByIssue, request);
			const template = document.createElement('template');
			template.innerHTML = data.html;
			const candidate = template.content.firstElementChild;
			const old = issueNode(id);
			const fits = data.issue.status === status && (type === 'all' || data.issue.type === type);
			const before = [...issues.children].find((row) => row.dataset.mhUpdated < candidate.dataset.mhUpdated || row.dataset.mhUpdated === candidate.dataset.mhUpdated && row.dataset.mhId < id);
			if (old || !fits || page === 1) applyIssue(id, candidate, force, before);
			else revisions.set(id, data.issue.revision);
			if (!old && fits && issueNode(id)) total++;
			if (old && !issueNode(id)) total--;
			updateEmpty();
			if (page > 1 || total >= pageSize || !old && fits && issues.children.length > pageSize) reconcilePage();
		}

		async function refreshIssue(id, revision = 0, force = false) {
			if (signal.aborted || (!force && revision && (revision <= (revisions.get(id) || 0) || revision <= (liveRequests.get(id) || 0)))) return;
			const request = ++nextRequest;
			// One scan can add a full page. Reconcile its rows in a single request.
			if (revision === 1 && !issueNode(id)) return reconcilePage();
			liveRequests.set(id, revision);
			try {
				applyResult(id, await fetchHealth('/' + encodeURIComponent(id), projectId, { signal }), request, force);
			} catch (error) {
				if (signal.aborted) return;
				if (error.code === 'pro_required') return showLocked();
				if (error.status === 404) {
					if (revision && revision < (revisions.get(id) || 0)) return;
					refreshedByIssue = Math.max(refreshedByIssue, request);
					removedRevisions.set(id, Math.max(revision, revisions.get(id) || 0));
					if (issueNode(id)) {
						applyIssue(id, null);
						if (selection === id) selection = undefined;
						total--;
						updateEmpty();
					}
					reconcilePage();
				} else if (force) {
					setError(error, () => refreshIssue(id, revision, true));
				}
			} finally {
				if (liveRequests.get(id) === revision) liveRequests.delete(id);
			}
		}

		function setImpact(row, title, message) {
			const label = row.querySelector('[data-mh-impact-label]');
			const text = row.querySelector('[data-mh-impact-text]');
			label.textContent = title || label.dataset.mhDefaultLabel;
			text.textContent = message || text.dataset.mhDefaultImpact;
		}

		function review(row, actionButton) {
			const form = row.querySelector('[data-mh-form]');
			const action = actionButton.dataset.mhAction;
			form.reset();
			form.dataset.action = action;
			form.dataset.effect = actionButton.dataset.mhEffect;
			form.querySelectorAll('fieldset').forEach((fields) => { fields.hidden = fields.disabled = fields.dataset.mhFields !== action; });
			form.querySelector('[data-mh-form-error]').hidden = true;
			form.querySelector('[data-mh-confirm]').textContent = ({ merge: 'Confirm merge', replace: 'Approve replacement', dismiss: 'Confirm dismissal', undo: 'Reverse and reopen' })[action] || 'Confirm';
			row.querySelector('[data-mh-actions]').hidden = true;
			form.hidden = false;
			updateImpact(form);
			form.querySelector('fieldset:not([disabled]) input, fieldset:not([disabled]) textarea, fieldset:not([disabled]) select, [name="reason"]').focus({ preventScroll: true });
		}

		function updateImpact(form) {
			const row = form.closest('[data-mh-id]');
			let message = form.dataset.effect;
			if (form.dataset.action === 'merge') {
				const title = form.elements.primary.selectedOptions[0].textContent;
				message += ' Primary record: ' + title + '.';
			}
			if (form.dataset.action === 'scope') {
				const scopes = [...form.querySelectorAll('[name="scope"]')].map((input) => input.value.trim());
				if (scopes.every(Boolean)) message += ` First record: ${scopes[0]}. Second record: ${scopes[1]}.`;
			}
			setImpact(row, 'After confirmation', message);
		}

		function closeReview(row) {
			const form = row.querySelector('[data-mh-form]');
			if (form.dataset.busy) return;
			const action = form.dataset.action;
			form.hidden = true;
			const latest = staleRows.get(row.dataset.mhId);
			if (latest) {
				const updated = applyIssue(row.dataset.mhId, latest, true);
				(updated?.querySelector('[data-mh-toggle]') || root.querySelector(`[data-mh-status="${status}"]`)).focus({ preventScroll: true });
				updateEmpty();
				return;
			}
			row.querySelector('[data-mh-actions]').hidden = false;
			setImpact(row);
			row.querySelector(`[data-mh-action="${action}"]`)?.focus({ preventScroll: true });
		}

		async function submit(form) {
			const row = form.closest('[data-mh-id]');
			const id = row.dataset.mhId;
			const button = form.querySelector('[data-mh-confirm]');
			if (button.disabled || form.dataset.busy) return;
			const fields = new FormData(form);
			const values = {
				revision: Number(row.dataset.mhRevision),
				action: form.dataset.action,
				reason: fields.get('reason')?.trim(),
				primary: fields.has('primary') ? Number(fields.get('primary')) : undefined,
				content: fields.get('content')?.trim(),
				scopes: fields.has('scope') ? fields.getAll('scope').map((scope) => scope.trim()) : undefined,
			};
			const errorText = form.querySelector('[data-mh-form-error]');
			errorText.hidden = true;
			if (!values.reason || values.content === '' || values.scopes?.includes('') || values.scopes?.length && values.scopes[0].toLowerCase() === values.scopes[1].toLowerCase()) {
				errorText.textContent = 'Enter a reason and complete the required fields. Use different names for separate scopes.';
				errorText.hidden = false;
				return;
			}
			form.dataset.busy = 'true';
			const inputs = form.querySelectorAll('[name]:not(:disabled), [data-mh-cancel]');
			inputs.forEach((input) => { input.disabled = true; });
			const label = button.textContent;
			button.textContent = 'Saving…';
			button.disabled = true;
			const request = ++nextRequest;
			try {
				const data = await fetchHealth('/' + encodeURIComponent(id), projectId, { body: values, signal });
				if (!data || signal.aborted) return;
				applyResult(id, data, request, true);
				announce(data.issue.status === 'open' ? 'Issue reopened.' : 'Resolution saved.', data.issue);
				if (document.activeElement === document.body) (resultButton.hidden ? root.querySelector(`[data-mh-status="${status}"]`) : resultButton).focus({ preventScroll: true });
			} catch (error) {
				if (signal.aborted) return;
				if (error.code === 'pro_required') return showLocked();
				errorText.textContent = error.message;
				errorText.hidden = false;
				if (error.status === 409 || error.status === 404) await refreshIssue(id, 0, error.status === 404);
			} finally {
				delete form.dataset.busy;
				inputs.forEach((input) => { input.disabled = false; });
				button.textContent = label;
				button.disabled = staleRows.has(id);
			}
		}

		async function scanProject() {
			const label = scan.lastElementChild;
			const request = ++nextRequest;
			scan.disabled = true;
			label.textContent = 'Scanning…';
			get('error').hidden = true;
			try {
				const data = await fetchHealth('/scan', projectId, { body: {}, signal });
				if (!data || signal.aborted) return;
				setCounts(data.counts, request);
				setScanTime(data.lastScan);
				refreshedByIssue = Math.max(refreshedByIssue, request);
				if (data.incomplete) announce('Some similarity checks failed. You can review the available results and try again later.');
				else announce(data.created ? `Scan complete. Found ${data.created} new ${data.created === 1 ? 'issue' : 'issues'}.` : 'Scan complete. No new issues found.');
				await loadPage({ quiet: true });
			} catch (error) {
				if (signal.aborted) return;
				if (error.code === 'pro_required') return showLocked();
				setError(error, scanProject);
			} finally {
				scan.disabled = false;
				label.textContent = 'Scan project';
			}
		}

		get('project').textContent = document.querySelector(`#project-list [data-id="${CSS.escape(projectId)}"] .project-item-name`)?.textContent || '';
		scan.addEventListener('click', scanProject);
		typeFilter.addEventListener('change', () => loadPage({ type: typeFilter.value, page: 1 }));
		get('retry').addEventListener('click', () => retry?.());
		root.addEventListener('input', (event) => {
			const form = event.target.closest('[data-mh-form]');
			if (form) updateImpact(form);
		});
		root.addEventListener('submit', (event) => {
			const form = event.target.closest('[data-mh-form]');
			if (!form) return;
			event.preventDefault();
			void submit(form);
		});
		root.addEventListener('click', (event) => {
			const button = event.target.closest('button');
			if (!button) return;
			const row = button.closest('[data-mh-id]');
			if (button.dataset.mhStatus && button.dataset.mhStatus !== status) void loadPage({ status: button.dataset.mhStatus, page: 1 });
			if (button.dataset.mhPage) void loadPage({ page: page + Number(button.dataset.mhPage) });
			if (!row) return;
			if (button.hasAttribute('data-mh-toggle')) {
				const old = selection && issueNode(selection);
				if (old) expand(old, false);
				selection = old === row ? null : row.dataset.mhId;
				expand(row, Boolean(selection));
			}
			if (button.dataset.mhAction) review(row, button);
			if (button.hasAttribute('data-mh-cancel')) closeReview(row);
			if (button.hasAttribute('data-mh-latest')) {
				const latest = staleRows.get(row.dataset.mhId);
				if (latest) {
					const updated = applyIssue(row.dataset.mhId, latest, true);
					(updated?.querySelector('[data-mh-toggle]') || root.querySelector(`[data-mh-status="${status}"]`)).focus({ preventScroll: true });
					updateEmpty();
				}
			}
			if (button.dataset.mhRecord) {
				void window.openItemModal(button.dataset.mhRecordType, button.dataset.mhRecord, { evidence: { projectId, at: button.dataset.sourceAt } });
				document.getElementById('chat-result-modal')?.addEventListener('hidden.bs.modal', () => button.focus({ preventScroll: true }), { once: true });
			}
		});
		root.addEventListener('keydown', (event) => {
			if (event.key !== 'Escape') return;
			const menu = event.target.closest('[data-mh-more][open]');
			if (!menu) return;
			menu.open = false;
			menu.querySelector('summary').focus();
		});
		void loadPage();
		return {
			projectId,
			refreshIssue,
			setScanTime,
			unmount() { lifecycle.abort(); clearTimeout(refreshTimer); },
		};
	}

	window.__sections.memoryHealth = {
		mount() {
			const root = document.querySelector('[data-memory-health]');
			if (!root) return;
			if (!currentProjectId) {
				root.querySelector('[data-mh-loading]').textContent = 'Select a project to view Memory Health.';
				return;
			}
			active = mount(root, currentProjectId);
		},
		unmount() { active?.unmount(); active = undefined; },
	};

	window.addEventListener('memory-health:changed', ({ detail: { project_id: projectId, id, revision, lastScan } }) => {
		const badge = projectId && sidebarCount(projectId);
		if (!badge) return;
		if (lastScan && active?.projectId === projectId) active.setScanTime(lastScan);
		if (!id) return;
		if (active?.projectId === projectId) return void active.refreshIssue(id, revision);
		clearTimeout(sidebarTimers.get(badge));
		sidebarTimers.set(badge, setTimeout(async () => {
			if (!badge.isConnected) return;
			const request = ++nextRequest;
			try {
				const data = await fetchHealth('/' + encodeURIComponent(id), projectId).catch((error) => {
					if (error.status === 404) return fetchHealth('', projectId);
					throw error;
				});
				updateSidebar(projectId, data?.counts, request);
			} catch (error) {
				if (error.status === 403 || error.status === 404) badge.textContent = '';
			}
		}, 200));
	});
})();

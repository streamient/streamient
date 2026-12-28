(function () {
	let root;
	let filters = {};
	let pending;
	let page = 1;
	let pages = 1;
	let total = 0;
	let readOnlyTotal = 0;
	let generation = 0;
	let busy = false;
	let loading;
	let tagRequest = 0;
	let appliedTags = [];
	let selectingAll = false;
	let selectionRequest = 0;
	let selectionAnchor = null;
	let tagPicker;
	let typePicker;
	let listeners = [];
	const rows = new Map();
	const selected = new Map();
	const revisions = new Map();
	const refreshes = new Map();
	const tombstones = new Set();
	const queuedEvents = new Map();
	const selectionChanges = new Set();
	const keyOf = (item) => item.type + ':' + item.id;
	const setButtonLoading = (button, loading) => {
		if (!button) return;
		button.disabled = loading;
		button.setAttribute('aria-busy', String(loading));
	};
	const element = (key) => root?.querySelector('[data-search-key="' + CSS.escape(key) + '"]');
	const on = (target, event, handler) => {
		target?.addEventListener(event, handler);
		listeners.push([target, event, handler]);
	};
	const persist = () => {
		if (!root || location.pathname !== '/search') return;
		const url = new URL(location.href);
		url.searchParams.set('search', JSON.stringify({ ...filters, page }));
		history.replaceState({ ...history.state, spaPath: '/search' }, '', url);
	};
	const updateSelection = () => {
		if (!root) return;
		root.querySelector('#search-selected').textContent = selected.size + ' selected';
		root.querySelector('#search-actions').classList.toggle('d-none', !selected.size);
		root.querySelector('#search-total').textContent = total + ' matching records';
		const selectAll = root.querySelector('#search-select-all');
		const selectable = total - readOnlyTotal;
		selectAll.checked = selected.size > 0 && selected.size >= selectable;
		selectAll.indeterminate = selected.size > 0 && selected.size < selectable;
		selectAll.disabled = busy || selectingAll || !selectable;
		selectAll.setAttribute('aria-busy', String(selectingAll));
		root.querySelector('#search-page-number').textContent = 'Page ' + page + ' of ' + pages;
		root.querySelector('#search-prev').disabled = loading?.button.id === 'search-prev' || page <= 1;
		root.querySelector('#search-next').disabled = loading?.button.id === 'search-next' || page >= pages;
		root.querySelector('#search-empty').classList.toggle('d-none', rows.size > 0);
		root.querySelectorAll('[data-search-action]').forEach((button) => { button.disabled = busy || !!loading || selectingAll || !selected.size; });
		root.querySelectorAll('.search-result').forEach((row) => {
			const checkbox = row.querySelector('.search-select');
			if (checkbox) checkbox.checked = selected.has(row.dataset.searchKey);
		});
	};
	const applyItem = (outcome, { sequence, epoch = generation, mutation = false } = {}) => {
		if (!root || epoch !== generation) return;
		const key = keyOf(outcome);
		if (sequence && refreshes.get(key) !== sequence) return;
		if (mutation) refreshes.set(key, (refreshes.get(key) || 0) + 1);
		const existing = element(key);
		if (!outcome.success) {
			if (existing) existing.querySelector('.search-item-error').textContent = outcome.error;
			return;
		}
		const revision = outcome.item?.version || '';
		const previous = revisions.get(key) || selected.get(key)?.version || '';
		const removed = tombstones.has(key);
		if (revision && revision < previous) return;
		if (!outcome.removed && removed && revision <= previous) return;
		const known = revisions.has(key) || rows.has(key) || selected.has(key);
		if (outcome.removed) {
			if (!removed && known) {
				total = Math.max(0, total - 1);
				if (outcome.id.startsWith('decision-')) readOnlyTotal = Math.max(0, readOnlyTotal - 1);
			}
			if (revision || previous) revisions.set(key, revision || previous);
			tombstones.add(key);
			selected.delete(key);
			existing?.remove();
			rows.delete(key);
		} else {
			if (existing || (!mutation && page === 1 && (!known || removed))) {
				const template = document.createElement('template');
				template.innerHTML = outcome.html;
				const next = template.content.firstElementChild;
				if (!next) return;
				const active = existing?.contains(document.activeElement) ? document.activeElement.className : '';
				if (existing) existing.replaceWith(next);
				else root.querySelector('#search-list').appendChild(next);
				rows.set(key, outcome.item);
				if (active) next.querySelector(active.includes('search-select') ? '.search-select' : '.search-open')?.focus({ preventScroll: true });
			}
			if (removed || !known) {
				total++;
				if (outcome.item.decision_key) readOnlyTotal++;
			}
			tombstones.delete(key);
			revisions.set(key, revision);
			if (mutation || selected.get(key)?.version !== revision) selected.delete(key);
		}
		updateSelection();
	};
	const refreshItem = async (type, id, created = false) => {
		const key = keyOf({ type, id });
		if (!root) return;
		if (busy || loading) { queuedEvents.set(key, { type, id, created: created || queuedEvents.get(key)?.created }); return; }
		if (!filters.per_page) return;
		if (selectingAll) selectionChanges.add(key);
		if (!created && !revisions.has(key) && !selected.has(key) && !tombstones.has(key) && !refreshes.has(key)) return;
		const sequence = (refreshes.get(key) || 0) + 1;
		refreshes.set(key, sequence);
		const epoch = generation;
		try {
			const data = await api('POST', '/search/item', { type, id, filters });
			applyItem(data.outcomes[0], { sequence, epoch });
		} catch (error) {
			if (epoch === generation && refreshes.get(key) === sequence) showError(error.message);
		}
	};
	const loadTags = (project) => api('GET', '/search/tags?' + new URLSearchParams({ project_id: project }));
	const setTags = (tags, picked = []) => {
		const options = [...new Set([...tags, ...picked])].sort().map((tag) => ({ value: tag, text: tag }));
		tagPicker.clear(true);
		tagPicker.clearOptions();
		tagPicker.addOptions(options);
		tagPicker.setValue(picked, true);
	};
	const showFilters = () => {
		root.querySelector('#search-query').value = filters.query;
		root.querySelector('#search-project').value = filters.project_id;
		typePicker.setValue(filters.types || [], true);
		setTags(appliedTags, filters.tags);
	};
	const load = async (button, proposed = filters, nextPage = 1, reset = false) => {
		if (!root || busy) return;
		if (loading) setButtonLoading(loading.button, false);
		const request = { button };
		loading = request;
		tagRequest++;
		setButtonLoading(button, true);
		updateSelection();
		try {
			const [data, options, { TomSelect }] = await Promise.all([api('POST', '/search/results', { ...proposed, page: nextPage, compact: true }), loadTags(proposed.project_id), import('/static/js/vendor.js')]);
			if (loading !== request) return;
			if (!typePicker) typePicker = new TomSelect(root.querySelector('#search-types'), { plugins: ['remove_button'], create: false, closeAfterSelect: true });
			if (!tagPicker) tagPicker = new TomSelect(root.querySelector('#search-tags'), { plugins: ['remove_button'], create: false, closeAfterSelect: true });
			generation++;
			tagRequest++;
			selectionAnchor = null;
			selectionRequest++;
			selectingAll = false;
			refreshes.clear();
			if (reset) { selected.clear(); tombstones.clear(); revisions.clear(); }
			filters = { ...data.filters, per_page: data.per_page };
			appliedTags = options.tags;
			if ((window.currentProjectId || '') !== filters.project_id) setActiveProject(filters.project_id || null);
			page = data.page;
			pages = data.pages;
			total = data.total;
			readOnlyTotal = total - (data.selectable_total ?? total);
			rows.clear();
			for (const item of data.items) {
				const key = keyOf(item);
				if (selected.get(key)?.version !== item.version) selected.delete(key);
				tombstones.delete(key);
				rows.set(key, item);
				revisions.set(key, item.version);
			}
			root.querySelector('#search-list').innerHTML = data.html;
			showFilters();
			persist();
		} catch (error) {
			if (loading !== request) return;
			tagRequest++;
			if (tagPicker) showFilters();
			showError(error.message);
		} finally {
			if (loading === request) {
				loading = null;
				setButtonLoading(button, false);
				updateSelection();
				flushEvents();
			}
		}
	};
	const runAction = async (action, extra, button, chosen) => {
		if (busy || !chosen.length) return;
		busy = true;
		const epoch = generation;
		const snapshot = filters;
		let done = 0;
		const failures = [];
		setButtonLoading(button, true);
		updateSelection();
		try {
			for (let offset = 0; offset < chosen.length; offset += 25) {
				const data = await api('POST', '/search/actions', { filters: snapshot, items: chosen.slice(offset, offset + 25), action, ...extra });
				if (data.outcomes.some((outcome) => outcome.success)) window.dispatchEvent(new CustomEvent('counts:refresh'));
				for (const outcome of data.outcomes) {
					applyItem(outcome, { epoch, mutation: true });
					if (outcome.success) done++;
					else failures.push(outcome.type + ' ' + outcome.id + ': ' + outcome.error);
				}
				if (root && epoch === generation) root.querySelector('#search-action-status').textContent = done + ' updated; ' + failures.length + ' failed.';
			}
			if (failures.length) showError(failures.slice(0, 5).join('\n') + (failures.length > 5 ? '\nRemaining failed records stay selected.' : ''));
			else showSuccess(done + ' records updated');
		} catch (error) {
			showError(error.message);
		} finally {
			busy = false;
			setButtonLoading(button, false);
			updateSelection();
			flushEvents();
		}
	};
	const flushEvents = () => {
		for (const event of queuedEvents.values()) refreshItem(event.type, event.id, event.created);
		queuedEvents.clear();
	};
	const actionDialog = async (action, button) => {
		const chosen = [...selected.values()];
		if (!chosen.length || busy) return;
		if (action === 'trash') {
			if (await confirmAction('Move to trash?', chosen.length + ' selected records will be moved to trash. Unsupported records stay selected.')) await runAction(action, {}, button, chosen);
			return;
		}
		const Modal = await ensureBootstrapModal();
		if (action === 'move') {
			const response = await fetch('/ajax/batch-project-picker?action=move');
			if (!response.ok) throw new Error('Unable to load destination projects');
			const container = document.getElementById('batch-project-modal-root');
			container.innerHTML = await response.text();
			const modalEl = container.querySelector('.modal');
			const form = container.querySelector('form');
			const modal = new Modal(modalEl);
			container.querySelector('h6').textContent = 'Move ' + chosen.length + ' selected records';
			modalEl.addEventListener('hide.bs.modal', (event) => { if (busy) event.preventDefault(); });
			modalEl.addEventListener('hidden.bs.modal', () => { modal.dispose(); container.replaceChildren(); }, { once: true });
			form.addEventListener('submit', async (event) => {
				event.preventDefault();
				const project_id = form.querySelector('select').value;
				if (!project_id) return;
				await runAction(action, { project_id }, form.querySelector('[type="submit"]'), chosen);
				modal.hide();
			});
			modal.show();
		} else {
			const modalEl = root.querySelector('#search-tags-modal');
			const form = root.querySelector('#search-tags-form');
			const modal = Modal.getOrCreateInstance(modalEl);
			root.querySelector('#search-tags-title').textContent = action === 'add_tags' ? 'Add tags' : 'Remove tags';
			root.querySelector('#search-tags-count').textContent = chosen.length + ' selected records. Emails and files retain their existing fields.';
			form.onsubmit = async (event) => {
				event.preventDefault();
				const tags = root.querySelector('#search-action-tags').value.split('\n').map((tag) => tag.trim()).filter(Boolean);
				if (!tags.length) return;
				await runAction(action, { tags }, form.querySelector('[type="submit"]'), chosen);
				modal.hide();
			};
			modal.show();
		}
	};
	window.__sections = window.__sections || {};
	window.__sections.search = {
		async open(input) {
			if (busy) return;
			if (pending) {
				pending = input;
				return;
			}
			pending = input;
			if (await navigateTo('/search') === false) pending = null;
		},
		mount() {
			root = document.getElementById('search-page');
			if (!root) return;
			let saved = {};
			try { saved = JSON.parse(new URLSearchParams(location.search).get('search') || '{}'); } catch (_) { /* Ignore invalid URL state. */ }
			const initial = pending || saved;
			pending = null;
			if (!Object.hasOwn(initial, 'project_id')) initial.project_id = window.currentProjectId || '';
			root.querySelector('#search-query').value = initial.query || '';
			root.querySelector('#search-project').value = initial.project_id || '';
			on(root.querySelector('#search-form'), 'submit', (event) => {
				event.preventDefault();
				if (busy) return;
				const proposed = { query: root.querySelector('#search-query').value, project_id: root.querySelector('#search-project').value, tags: [...root.querySelector('#search-tags').selectedOptions].map((option) => option.value), types: [...root.querySelector('#search-types').selectedOptions].map((option) => option.value) };
				load(root.querySelector('#search-submit'), proposed, 1, true);
			});
			on(root.querySelector('#search-project'), 'change', async (event) => {
				const request = ++tagRequest;
				try {
					const data = await loadTags(event.currentTarget.value);
					if (request === tagRequest && tagPicker) setTags(data.tags, filters.tags);
				} catch (error) {
					if (request === tagRequest) showError(error.message);
				}
			});
			on(root.querySelector('#search-list'), 'click', (event) => {
				if (busy || !event.target.matches('.search-select')) return;
				selectionRequest++;
				selectingAll = false;
				const key = event.target.closest('.search-result').dataset.searchKey;
				const keys = Array.from(root.querySelectorAll('.search-result'), (row) => row.dataset.searchKey);
				const start = keys.indexOf(selectionAnchor);
				const end = keys.indexOf(key);
				const range = event.shiftKey && start !== -1 ? keys.slice(Math.min(start, end), Math.max(start, end) + 1) : [key];
				for (const recordKey of range) {
					if (rows.get(recordKey)?.decision_key) continue;
					if (event.target.checked) selected.set(recordKey, rows.get(recordKey));
					else selected.delete(recordKey);
				}
				selectionAnchor = key;
				updateSelection();
			});
			on(root.querySelector('#search-list'), 'click', (event) => {
				if (!event.target.closest('.search-open')) return;
				const item = rows.get(event.target.closest('.search-result').dataset.searchKey);
				if (item.type === 'vault_files') window.open('/api/v1/obsidian/files/' + encodeURIComponent(item.id) + '/content', '_blank', 'noopener');
				else openResultModal(item.type === 'pages' ? { ...item, text_content: item.excerpt, description: item.excerpt } : item);
			});
			on(root.querySelector('#search-clear'), 'click', () => {
				if (busy) return;
				selectionAnchor = null;
				selectionRequest++;
				selectingAll = false;
				selected.clear();
				updateSelection();
			});
			on(root.querySelector('#search-select-all'), 'change', async (event) => {
				if (busy) return;
				const request = ++selectionRequest;
				if (!event.currentTarget.checked) {
					selectionAnchor = null;
					selectingAll = false;
					selected.clear();
					updateSelection();
					return;
				}
				const epoch = generation;
				selectionChanges.clear();
				selectingAll = true;
				updateSelection();
				try {
					const data = await api('POST', '/search/selection', filters);
					if (epoch !== generation || request !== selectionRequest) return;
					selectionAnchor = null;
					selected.clear();
					for (const item of data.items) {
						const key = keyOf(item);
						if (tombstones.has(key)) continue;
						// Never replace the version on screen with a newer, unseen selection.
						if (selectionChanges.has(key) || (revisions.has(key) && item.version !== revisions.get(key))) {
							if (!revisions.has(key)) revisions.set(key, item.version);
							if (!selectionChanges.has(key) || !refreshes.has(key)) refreshItem(item.type, item.id);
							continue;
						}
						selected.set(key, item);
						revisions.set(key, item.version);
					}
				} catch (error) {
					if (epoch === generation && request === selectionRequest) showError(error.message);
				}
				finally {
					if (request === selectionRequest) { selectingAll = false; selectionChanges.clear(); }
					updateSelection();
				}
			});
			for (const [id, delta] of [['search-prev', -1], ['search-next', 1]]) on(root.querySelector('#' + id), 'click', (event) => { load(event.currentTarget, filters, page + delta); });
			root.querySelectorAll('[data-search-action]').forEach((button) => on(button, 'click', () => actionDialog(button.dataset.searchAction, button).catch((error) => showError(error.message))));
			on(root.querySelector('#search-tags-modal'), 'hide.bs.modal', (event) => { if (busy) event.preventDefault(); });
			for (const [eventType, type] of [['note', 'notes'], ['memory', 'memory'], ['url', 'urls'], ['email', 'emails']]) for (const action of ['created', 'updated', 'deleted']) on(window, eventType + ':' + action, (event) => { refreshItem(type, String(event.detail._id || event.detail.id), action === 'created'); });
			for (const event of ['item-modal-saved', 'item-modal-deleted']) on(window, event, (event) => { refreshItem(event.detail.type === 'memories' ? 'memory' : event.detail.type, event.detail.id); });
			load(root.querySelector('#search-submit'), initial, Number(initial.page) || 1, true);
		},
		unmount() {
			generation++;
			loading = null;
			tagRequest++;
			filters = {};
			appliedTags = [];
			page = pages = 1;
			total = 0;
			selectionAnchor = null;
			selectionRequest++;
			selectingAll = false;
			tagPicker?.destroy();
			tagPicker = null;
			typePicker?.destroy();
			typePicker = null;
			listeners.forEach(([target, event, handler]) => target?.removeEventListener(event, handler));
			listeners = [];
			root = null;
			rows.clear(); selected.clear(); revisions.clear(); refreshes.clear(); tombstones.clear(); queuedEvents.clear();
		},
	};
})();

// Batch selection & actions for notes, memories, urls — mount/unmount for SPA navigation
(function () {
	var toolbar, batchType, batchActions, selectAllCb, batchCount;
	var batchDeleteBtn, batchMoveBtn, batchCopyBtn, selectAllBanner, batchDismissBtn;
	var selectAllRecords = false;
	var failedSelection = new Set();
	var versions = new Map();
	var review = null;
	var revision = 0;
	var closePicker = null;
	var lastChecked = null;
	var docListeners = [];
	var projectPickerOpening = null;
	var pendingDelete = null;

	function current(request) {
		return request.revision === revision && request.project === currentProjectId && request.toolbar === toolbar;
	}

	function snapshot() {
		return { revision: revision, project: currentProjectId, toolbar: toolbar };
	}

	function select(cb, checked) {
		cb.checked = checked;
		if (!checked) {
			versions.delete(cb.value);
			failedSelection.delete(cb.value);
		} else if (!versions.has(cb.value)) {
			versions.set(cb.value, cb.closest('[data-id]')?.dataset.updatedAt);
		}
	}

	function addDocListener(event, handler, capture) {
		document.addEventListener(event, handler, !!capture);
		docListeners.push([event, handler, !!capture]);
	}

	function getSelected() {
		return Array.from(new Set([...failedSelection, ...Array.from(document.querySelectorAll('.batch-cb:checked')).map(function (cb) { return cb.value; })]));
	}

	function getAllCheckboxes() {
		return document.querySelectorAll('.batch-cb');
	}

	function clearSelectAllRecords() {
		projectPickerOpening = null;
		selectAllRecords = false;
		review = null;
		revision++;
		if (selectAllBanner) selectAllBanner.classList.add('d-none');
	}

	function updateBatchBar() {
		if (!batchActions || pendingDelete?.progress) return;
		var all = getAllCheckboxes();
		var checked = 0;
		all.forEach(function (cb) {
			if (failedSelection.has(cb.value)) cb.checked = true;
			if (selectAllRecords && !cb.checked && Date.parse(cb.closest('[data-id]')?.dataset.updatedAt) < Date.parse(review.selected_at)) select(cb, true);
			if (cb.checked) checked++;
		});
		var count = selectAllRecords ? review.count : getSelected().length;

		if (selectAllRecords) {
			batchCount.textContent = 'All ' + review.count + ' selected';
		} else {
			batchCount.textContent = count + ' selected';
		}

		if (count > 0) {
			batchActions.classList.remove('d-none');
		} else {
			batchActions.classList.add('d-none');
		}

		selectAllCb.checked = all.length > 0 && checked === all.length;
		selectAllCb.indeterminate = checked > 0 && checked < all.length;
	}

	function resetBatch() {
		closePicker?.();
		if (pendingDelete) finishDelete(pendingDelete);
		failedSelection.clear();
		versions.clear();
		lastChecked = null;
		getAllCheckboxes().forEach(function (cb) { cb.checked = false; });
		if (!selectAllCb) return;
		selectAllCb.checked = false;
		selectAllCb.indeterminate = false;
		batchActions.classList.add('d-none');
		clearSelectAllRecords();
	}

	function buildBatchBody(extra) {
		var body = Object.assign({ type: batchType }, extra || {});
		if (selectAllRecords) {
			if (currentProjectId !== review.project) throw new Error('Project changed. Select the items again.');
			body.all = true;
			body.visible_ids = Array.from(getAllCheckboxes()).slice(0, 1000).map(function (cb) { return cb.value; });
			body.count = review.count;
			body.selected_at = review.selected_at;
			body.selection_token = review.selection_token;
			if (review.project) body.filterProject = review.project;
		} else {
			body.ids = getSelected();
			body.visible_ids = body.ids.slice(0, 1000);
			body.expected_updated_at = Object.fromEntries(body.ids.map(function (id) { return [id, versions.get(id)]; }));
		}
		return body;
	}

	function getActionCount() {
		return selectAllRecords ? review.count : getSelected().length;
	}

	async function getProjectPickerHtml(action, request) {
		var params = new URLSearchParams({ action: action });
		if (currentProjectId) params.set('current', currentProjectId);
		var res = await fetch('/ajax/batch-project-picker?' + params);
		if (!current(request)) return '';
		if (isLoginRedirect(res)) {
			redirectToLogin();
			return '';
		}
		if (!res.ok) throw new Error('Failed to load projects');
		return res.text();
	}

	function setProjectPickerBusy(form, busy) {
		form.dataset.busy = busy ? 'true' : 'false';
		form.querySelector('[data-batch-project-submit]').disabled = busy;
		var submit = form.querySelector('[data-batch-project-submit]');
		if (busy) submit?.setAttribute('aria-busy', 'true');
		else submit?.removeAttribute('aria-busy');
		form.querySelector('[data-batch-project-spinner]')?.classList.toggle('d-none', !busy);
	}

	async function onSelectAllChange() {
		var checked = selectAllCb.checked;
		clearSelectAllRecords();
		failedSelection.clear();
		versions.clear();
		getAllCheckboxes().forEach(function (cb) { select(cb, checked); });
		updateBatchBar();

		if (checked && selectAllBanner) {
			var request = snapshot();
			var params = new URLSearchParams({ type: batchType });
			if (currentProjectId) params.set('project', currentProjectId);
			try {
				var data = await api('GET', '/batch/count?' + params);
				if (!current(request) || !selectAllCb.checked || !data.selection_token) return;
				review = { project: request.project, count: data.count, selected_at: data.selected_at, selection_token: data.selection_token };
				var visibleCount = getAllCheckboxes().length;

				if (data.count > visibleCount) {
					selectAllBanner.querySelector('[data-batch-summary]').textContent = 'All ' + visibleCount + ' items on this page are selected.';
					selectAllBanner.querySelector('#select-all-records-link').textContent = 'Select all ' + data.count + ' items';
					selectAllBanner.querySelector('#select-all-records-link').classList.remove('d-none');
					selectAllBanner.querySelector('#clear-all-records-link').classList.add('d-none');
					selectAllBanner.classList.remove('d-none');
				}
			} catch (e) {
				// Silently fail
			}
		}
	}

	function onBannerClick(e) {
		if (e.target.id === 'select-all-records-link') {
			e.preventDefault();
			if (!review || review.project !== currentProjectId) return;
			revision++;
			selectAllRecords = true;
			batchCount.textContent = 'All ' + review.count + ' selected';
			selectAllBanner.querySelector('[data-batch-summary]').textContent = 'All ' + review.count + ' items are selected.';
			selectAllBanner.querySelector('#select-all-records-link').classList.add('d-none');
			selectAllBanner.querySelector('#clear-all-records-link').classList.remove('d-none');
			updateBatchBar();
		} else if (e.target.id === 'clear-all-records-link') {
			e.preventDefault();
			resetBatch();
		}
	}

	function onDocChange(e) {
		if (e.target.classList.contains('batch-cb')) {
			clearSelectAllRecords();
			if (e.target.checked) versions.delete(e.target.value);
			select(e.target, e.target.checked);
			updateBatchBar();
		}
	}

	function onDocClick(e) {
		var cb = e.target.classList.contains('batch-cb')
			? e.target
			: e.target.closest('.batch-cb-wrap')?.querySelector('.batch-cb');

		if (!cb) return;
		if (pendingDelete?.progress) {
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		if (e.target.closest('.batch-cb-wrap')) e.stopPropagation();
		if (e.target !== cb) {
			e.preventDefault();
			cb.checked = !cb.checked;
			cb.dispatchEvent(new Event('change', { bubbles: true }));
		}

		if (e.shiftKey && lastChecked && lastChecked !== cb) {
			var all = Array.from(getAllCheckboxes());
			var start = all.indexOf(lastChecked);
			var end = all.indexOf(cb);
			if (start !== -1 && end !== -1) {
				var low = Math.min(start, end);
				var high = Math.max(start, end);
				var checked = cb.checked;
				clearSelectAllRecords();
				for (var i = low; i <= high; i++) select(all[i], checked);
				updateBatchBar();
			}
		}

		lastChecked = cb;
	}

	function dispatchOutcomes(result) {
		(result.outcomes || []).forEach(function (outcome) { window.dispatchEvent(new CustomEvent(outcome.event, { detail: outcome.item })); });
	}

	async function sendDeletePage(request, page) {
		for (var retry = 0; ; retry++) {
			if (request.leaving) await request.leaving;
			if (!current(request)) return;
			updateDeleteProgress(request, request.meter.value);
			try {
				return await api('POST', '/batch/delete', page);
			} catch (err) {
				// Only a rate-limit rejection guarantees this page was never processed.
				if (err.status !== 429 || retry >= 2 || !current(request)) throw err;
				var delay = Number(err.retryAfter) * 1000 || Date.parse(err.retryAfter) - Date.now();
				if (!(delay > 0)) delay = 1000 * 2 ** retry;
				request.label.textContent += ' · Retrying in ' + Math.ceil(delay / 1000) + 's';
				await new Promise(function (resolve) {
					var timer = setTimeout(resolve, delay);
					request.cancelWait = function () { clearTimeout(timer); resolve(); };
				});
				request.cancelWait = null;
			}
		}
	}

	async function submitBatch(action, request, extra) {
		var body = buildBatchBody(extra);
		var path = '/batch/' + action;
		var size = request.progress ? 25 : 1000;
		if (!request.progress && (body.all || body.ids.length <= size)) return api('POST', path, body);

		var total = { success_count: 0, failed: [], failed_count: 0, warning_count: 0 };
		var cursor;
		for (var offset = 0; offset < (body.count || body.ids.length); offset += size) {
			var page = { ...body };
			if (body.all) {
				page.paged = true;
				if (cursor) page.cursor = cursor;
			} else {
				page.ids = page.visible_ids = body.ids.slice(offset, offset + size);
				page.expected_updated_at = Object.fromEntries(page.ids.map(function (id) { return [id, body.expected_updated_at[id]]; }));
			}
			var result;
			try {
				result = request.progress ? await sendDeletePage(request, page) : await api('POST', path, page);
			} catch (err) {
				if (request.progress) {
					total.interrupted = err.message + '. Confirmed ' + total.success_count + ' of ' + request.count + ' deleted. Check Trash before retrying.';
				} else {
					if (!offset) throw err;
					total.interrupted = 'Batch interrupted. Review the remaining items before retrying.';
				}
				break;
			}
			if (!current(request)) return;
			dispatchOutcomes(result);
			total.success_count += result.success_count;
			total.warning_count += result.warning_count || 0;
			total.failed_count += result.failed_count ?? result.failed.length;
			total.failed.push(...result.failed);
			if (request.progress) updateDeleteProgress(request, total.success_count);
			if (body.all) {
				cursor = result.next_cursor;
				if (!cursor) break;
			}
		}
		if (request.progress && !total.interrupted && total.success_count + total.failed_count < request.count) {
			total.interrupted = 'The selection changed. Review the remaining emails.';
		}
		total.failures_truncated = total.failed_count > total.failed.length;
		return total;
	}

	function applyBatchResult(result, action) {
		dispatchOutcomes(result);
		// success_ids is bounded by visible_ids. Retry only confirmed failures.
		failedSelection.clear();
		var original = versions;
		versions = new Map();
		(result.failed || []).forEach(function (failure) {
			var id = String(failure.id);
			failedSelection.add(id);
			versions.set(id, failure.expected_updated_at || original.get(id));
		});
		getAllCheckboxes().forEach(function (cb) { cb.checked = failedSelection.has(cb.value); });
		clearSelectAllRecords();
		updateBatchBar();
		window.dispatchEvent(new CustomEvent('batch-done'));
		var processed = result.success_count ?? result[action === 'delete' ? 'deleted' : action === 'move' ? 'moved' : 'copied'] ?? 0;
		var summary = processed + ' ' + (action === 'delete' ? 'moved to trash' : action === 'move' ? 'moved' : 'copied');
		var failedCount = result.failed_count ?? result.failed?.length ?? 0;
		var messages = [];
		if (failedCount) messages.push(failedCount + ' item(s) failed' + (result.failed?.[0]?.error ? ': ' + result.failed[0].error : '') + (result.failures_truncated ? '. Only some failures are shown. Please narrow the selection to retry the remaining items.' : '.'));
		if (result.interrupted) messages.push(result.interrupted);
		if (result.warning_count) messages.push(result.warning_count + (action === 'delete' ? ' item(s) moved to Trash have pending updates.' : ' saved item(s) have Obsidian sync pending.'));
		if (messages.length) showError((processed ? summary + '. ' : '') + messages.join(' '));
		else if (processed) showSuccess(summary);
		return !failedCount && !result.interrupted;
	}

	function updateDeleteProgress(request, deleted) {
		request.meter.value = deleted;
		request.label.textContent = deleted + ' of ' + request.count + ' deleted';
	}

	function warnBeforeUnload(event) {
		event.preventDefault();
		event.returnValue = true;
	}

	async function confirmLeave(fromHistory = false) {
		var request = pendingDelete;
		if (request.leaving) return fromHistory ? request.leaving : false;
		request.leaving = confirmAction('Stop deleting emails?', request.meter.value + ' of ' + request.count + ' deleted. The current batch may still finish. Leaving stops the remaining batches.', 'Stop and leave', 'Keep deleting');
		try {
			if (!await request.leaving) return false;
			if (pendingDelete !== request) return false;
			resetBatch();
			window.dispatchEvent(new CustomEvent('batch-done'));
			return true;
		} finally {
			request.leaving = null;
		}
	}

	function finishDelete(request) {
		if (pendingDelete !== request) return;
		pendingDelete = null;
		if (request.progress) {
			delete window.__sections.batch.confirmLeave;
			window.removeEventListener('beforeunload', warnBeforeUnload);
			request.cancelWait?.();
			request.progress.classList.add('d-none');
			selectAllCb.disabled = false;
			updateBatchBar();
		}
		batchDeleteBtn.disabled = false;
		batchDeleteBtn.removeAttribute('aria-busy');
	}

	async function onDelete() {
		if (!getActionCount() || batchDeleteBtn.disabled || projectPickerOpening || closePicker) return;
		revision++;
		var request = snapshot();
		pendingDelete = request;
		if (batchType === 'emails') {
			window.__sections.batch.confirmLeave = confirmLeave;
			window.addEventListener('beforeunload', warnBeforeUnload);
			request.count = getActionCount();
			request.progress = document.getElementById('batch-delete-progress');
			request.meter = document.getElementById('batch-delete-meter');
			request.label = document.getElementById('batch-delete-count');
			request.meter.max = request.count;
			updateDeleteProgress(request, 0);
			selectAllCb.disabled = true;
			batchActions.classList.add('d-none');
			request.progress.classList.remove('d-none');
		}
		batchDeleteBtn.disabled = true;
		batchDeleteBtn.setAttribute('aria-busy', 'true');
		try {
			var result = await submitBatch('delete', request);
			if (request.leaving) await request.leaving;
			if (current(request)) applyBatchResult(result, 'delete');
		} catch (err) { if (current(request)) showError(err.message || 'Batch deletion failed'); }
		finally { finishDelete(request); }
	}

	async function pickProject(action) {
		var count = getActionCount();
		if (!count || projectPickerOpening || closePicker || batchDeleteBtn.disabled) return;

		var root = document.getElementById('batch-project-modal-root');
		if (!root) return showError('Project picker is unavailable.');
		revision++;
		var request = snapshot();
		projectPickerOpening = request;
		try {
			var html = await getProjectPickerHtml(action, request);
			if (!html || !current(request)) return;
			var Modal = await ensureBootstrapModal();
			if (!current(request)) return;
			root.innerHTML = html;
			var modalEl = root.querySelector('#batchProjectModal');
			var form = root.querySelector('#batch-project-form');
			var select = root.querySelector('#batch-project-select');
			if (!modalEl || !form || !select) throw new Error('Project picker is unavailable');

			var modal = Modal.getOrCreateInstance(modalEl);
			var close = function () {
				if (closePicker === close) closePicker = null;
				setProjectPickerBusy(form, false);
				modal.hide();
			};
			closePicker = close;
			modalEl.addEventListener('hide.bs.modal', function (event) {
				if (form.dataset.busy === 'true') event.preventDefault();
			});
			modalEl.addEventListener('hidden.bs.modal', function () {
				if (closePicker === close) closePicker = null;
				modal.dispose();
				if (root.contains(modalEl)) root.replaceChildren();
			}, { once: true });
			select.addEventListener('change', function () { select.classList.remove('is-invalid'); });
			form.addEventListener('submit', async function (event) {
				event.preventDefault();
				if (form.dataset.busy === 'true' || closePicker !== close) return;
				if (!current(request) || !getActionCount()) return close();
				var project = select.value;
				if (!project) {
					select.classList.add('is-invalid');
					select.focus();
					return;
				}

				select.classList.remove('is-invalid');
				setProjectPickerBusy(form, true);
				try {
					var result = await submitBatch(action, request, { project: project });
					if (closePicker !== close) return;
					if (!current(request)) return close();
					setProjectPickerBusy(form, false);
					if (applyBatchResult(result, action) || !getActionCount()) close();
					else { request = snapshot(); select.focus(); }
				} catch (err) {
					if (closePicker !== close) return;
					if (!current(request)) return close();
					setProjectPickerBusy(form, false);
					showError(err.message || 'Batch action failed');
				}
			});
			modal.show();
		} catch (err) {
			if (!current(request)) return;
			root.replaceChildren();
			showError(err.message || 'Failed to load projects');
		} finally {
			if (projectPickerOpening === request) projectPickerOpening = null;
		}
	}

	function mount() {
		toolbar = document.getElementById('batch-toolbar');
		if (!toolbar) return;

		batchType = toolbar.dataset.type;
		batchActions = document.getElementById('batch-actions');
		selectAllCb = document.getElementById('select-all-cb');
		batchCount = document.getElementById('batch-count');
		batchDeleteBtn = document.getElementById('batch-delete-btn');
		batchMoveBtn = document.getElementById('batch-move-btn');
		batchCopyBtn = document.getElementById('batch-copy-btn');
		selectAllBanner = document.getElementById('select-all-records-banner');
		batchDismissBtn = document.getElementById('batch-dismiss-btn');

		selectAllRecords = false;
		review = null;
		revision++;
		lastChecked = null;

		selectAllCb?.addEventListener('change', onSelectAllChange);
		selectAllBanner?.addEventListener('click', onBannerClick);
		batchDeleteBtn?.addEventListener('click', onDelete);
		batchMoveBtn?.addEventListener('click', function () { pickProject('move'); });
		batchCopyBtn?.addEventListener('click', function () { pickProject('copy'); });
		batchDismissBtn?.addEventListener('click', resetBatch);
		window.addEventListener('project-changed', resetBatch);
		window.addEventListener('search-project-changed', resetBatch);

		addDocListener('change', onDocChange);
		addDocListener('click', onDocClick, true);

		window.updateBatchBar = updateBatchBar;
	}

	function unmount() {
		selectAllCb?.removeEventListener('change', onSelectAllChange);
		window.removeEventListener('project-changed', resetBatch);
		window.removeEventListener('search-project-changed', resetBatch);
		resetBatch();
		for (var i = 0; i < docListeners.length; i++) {
			document.removeEventListener(docListeners[i][0], docListeners[i][1], docListeners[i][2]);
		}
		docListeners.length = 0;
		toolbar = null;
		batchActions = null;
		selectAllCb = null;
		batchCount = null;
		batchDeleteBtn = null;
		batchMoveBtn = null;
		batchCopyBtn = null;
		selectAllBanner = null;
		batchDismissBtn = null;
		window.updateBatchBar = null;
	}

	window.__sections = window.__sections || {};
	window.__sections.batch = { mount: mount, unmount: unmount };
})();

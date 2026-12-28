// Notes section - mount/unmount for SPA navigation
(function () {
	var PAGE_SIZE = 50;
	var listEl, newBtn, pond, infiniteScroll, closeImport;
	var windowListeners = [];
	var loadingMore = false;
	var hasMore = false;
	var itemUpdater;
	var loadSeq = 0;

	function addWindowListener(event, handler) {
		window.addEventListener(event, handler);
		windowListeners.push([event, handler]);
	}

	function notesPath(offset) {
		var params = ['offset=' + offset, 'limit=' + PAGE_SIZE];
		if (currentProjectId) params.push('project=' + encodeURIComponent(currentProjectId));
		return '/notes?' + params.join('&');
	}

	function bindNoteItem(el) {
		el.addEventListener('keydown', function (event) { if (event.target === el && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); el.click(); } });
		el.addEventListener('click', function (e) {
			if (e.target.closest('.batch-cb-wrap')) return;
			window.openItemModal('notes', el.dataset.id);
		});
	}

	async function loadNotes() {
		if (!listEl) return;
		var seq = ++loadSeq;
		itemUpdater.reset();
		loadingMore = false;
		hasMore = false;
		var data = await api('GET', notesPath(0));
		if (!listEl || seq !== loadSeq) return;
		var notes = data.notes || [];
		hasMore = notes.length === PAGE_SIZE;
		itemUpdater.append(notes);
		infiniteScroll?.kick();
	}

	async function loadMoreNotes() {
		if (!listEl || loadingMore || !hasMore) return;
		loadingMore = true;
		var seq = loadSeq;
		var appended = false;
		try {
			var data = await api('GET', notesPath(listEl.querySelectorAll('.note-item').length));
			if (!listEl || seq !== loadSeq) return;
			var notes = data.notes || [];
			hasMore = notes.length === PAGE_SIZE;
			itemUpdater.append(notes);
			appended = notes.length > 0;
		} catch (err) {
			if (seq === loadSeq) showError('Failed to load more notes: ' + (err.message || 'Unknown error'));
		} finally {
			if (seq === loadSeq) {
				loadingMore = false;
				if (appended) infiniteScroll?.kick();
			}
		}
	}

	function setupInfiniteScroll() {
		var root = document.getElementById('main-content');
		if (infiniteScroll) infiniteScroll.destroy();
		infiniteScroll = window.kkInfiniteScroll?.create({
			root: root,
			insertAfter: listEl,
			sentinelClass: 'notes-scroll-sentinel',
			canLoad: function () { return Boolean(listEl) && !loadingMore && hasMore; },
			onLoadMore: loadMoreNotes,
		});
	}

	function setupFilePond() {
		if (typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode) return;
		var dropZone = document.getElementById('notes-drop-zone');
		var dropOverlay = document.getElementById('drop-overlay');
		var filepondInput = document.getElementById('import-filepond');

		if (!dropZone || !dropOverlay || !filepondInput || !window.FilePond) return;

		pond = FilePond.create(filepondInput, {
			name: 'file',
			beforeAddFile: function (item) {
				if (!conversationFile.test(item.filename)) return true;
				showError('Use Import → AI conversation to review these files locally.');
				return false;
			},
			allowMultiple: true,
			credits: false,
			server: {
				process: {
					url: '/api/v1/notes/import',
					method: 'POST',
					headers: { 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]')?.content || '' },
					ondata: function (formData) {
						if (currentProjectId) formData.append('project', currentProjectId);
						return formData;
					},
					onload: function (response) { return response; },
					onerror: function (response) { return response; },
				},
			},
		});

		document.getElementById('document-import-btn')?.addEventListener('click', () => pond.browse());
		var pondRoot = dropZone.querySelector('.filepond--root');
		if (pondRoot) pondRoot.classList.add('d-none');
		var successCount = 0;
		var errorCount = 0;

		function updatePondVisibility() {
			if (!pondRoot || !pond) return;
			if (pond.getFiles().length > 0) pondRoot.classList.add('filepond--active');
			else pondRoot.classList.remove('filepond--active');
		}

		function removePondItem(fileItem) {
			if (!pond || !fileItem) return;
			pond.removeFile(fileItem.id);
			updatePondVisibility();
		}

		pond.on('addfile', function (error, fileItem) {
			if (error) return;
			if (fileItem && fileItem.fileSize === 0) {
				removePondItem(fileItem);
				return;
			}
			updatePondVisibility();
		});

		pond.on('processfile', function (error, fileItem) {
			if (error) errorCount++;
			else { successCount++; itemUpdater.update({ detail: { _id: fileItem.serverId } }); }
			removePondItem(fileItem);
		});

		pond.on('processfiles', function () {
			if (successCount > 0) {
				showSuccess(successCount + ' file' + (successCount > 1 ? 's' : '') + ' imported as notes');
			}
			if (errorCount > 0) {
				showError(errorCount + ' file' + (errorCount > 1 ? 's' : '') + ' could not be imported');
			}
			successCount = 0;
			errorCount = 0;
			updatePondVisibility();
		});

		pond.on('warning', function (error) {
			if (error?.body) showError(error.body);
		});

		var dragCounter = 0;
		dropZone.addEventListener('dragenter', function (e) {
			e.preventDefault();
			dragCounter++;
			if (dragCounter === 1) dropOverlay.classList.remove('d-none');
		});
		dropZone.addEventListener('dragover', function (e) { e.preventDefault(); });
		dropZone.addEventListener('dragleave', function (e) {
			e.preventDefault();
			dragCounter--;
			if (dragCounter <= 0) { dragCounter = 0; dropOverlay.classList.add('d-none'); }
		});
		dropZone.addEventListener('drop', function (e) {
			e.preventDefault();
			dragCounter = 0;
			dropOverlay.classList.add('d-none');
			if (e.dataTransfer?.files?.length) pond.addFiles(Array.from(e.dataTransfer.files));
		});
	}

	function onModalSaved(e) { if (e.detail?.type === 'notes') itemUpdater.update(e); }
	function onModalDeleted(e) { if (e.detail?.type === 'notes') itemUpdater.remove(e); }

	function mount() {
		listEl = document.getElementById('notes-list');
		itemUpdater = window.StreamientListItems.create({ list: listEl, type: 'note', endpoint: 'notes', bind: bindNoteItem });
		newBtn = document.getElementById('new-note-btn');
		newBtn?.addEventListener('click', function () { window.openItemModal('notes'); });

		addWindowListener('project-changed', loadNotes);
		addWindowListener('note:created', itemUpdater.update);
		addWindowListener('note:updated', itemUpdater.update);
		addWindowListener('note:deleted', itemUpdater.remove);
		addWindowListener('item-modal-saved', onModalSaved);
		addWindowListener('item-modal-deleted', onModalDeleted);

		const button = document.getElementById('conversation-import-btn');
		button?.addEventListener('click', async () => {
			try {
				const { openImport } = await import('./conversation_import.js');
				if (button.isConnected) closeImport = await openImport(itemUpdater, button);
			} catch {
				showError('Could not open the importer. Please refresh and try again.');
			}
		});
		setupInfiniteScroll();
		loadNotes();
		setupFilePond();

		var openId = new URLSearchParams(window.location.search).get('open');
		if (openId) window.openItemModal('notes', openId);
	}

	function unmount() {
		loadSeq++;
		closeImport?.();
		closeImport = null;
		itemUpdater?.destroy();
		for (var i = 0; i < windowListeners.length; i++) {
			window.removeEventListener(windowListeners[i][0], windowListeners[i][1]);
		}
		windowListeners.length = 0;
		if (infiniteScroll) infiniteScroll.destroy();
		infiniteScroll = null;
		if (pond) { pond.destroy(); pond = null; }
		listEl = null;
		newBtn = null;
	}

	window.__sections = window.__sections || {};
	window.__sections.notes = { mount: mount, unmount: unmount };
})();

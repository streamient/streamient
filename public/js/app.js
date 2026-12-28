const API = '/api/v1';

function isStreamientDemoMode() {
	return typeof __streamient_demo_mode === 'boolean' && __streamient_demo_mode;
}

function demoFetchOptions(options) {
	var next = { ...(options || {}) };
	if (!isStreamientDemoMode()) return next;
	next.headers = { ...(next.headers || {}), 'X-Streamient-Demo': '1' };
	return next;
}

function handleDemoExpiredResponse(res) {
	if (isStreamientDemoMode() && res.status === 410) {
		window.location.href = '/dashboard?demo=false';
		return true;
	}
	return false;
}

// Redirect to login when session is expired
function redirectToLogin() {
	const recovery = document.getElementById('signup-confirm-expired');
	if (recovery) {
		document.getElementById('signup-confirm-pending').hidden = true;
		document.getElementById('resend-verification').hidden = true;
		recovery.hidden = false;
		const token = document.querySelector('meta[name="csrf-token"]');
		token.signupError = Object.assign(new Error('Keep this tab open. Sign in with a magic link in another tab, then return to save your draft.'), { code: 'signup_reauth' });
		throw token.signupError;
	}
	window.location.href = '/login';
}

// Check if a fetch response was redirected to the login page
function isLoginRedirect(res) {
	return res.redirected && new URL(res.url).pathname.startsWith('/login');
}

async function api(method, path, body) {
	const options = {
		method,
		headers: { 'Content-Type': 'application/json' },
	};
	if (isStreamientDemoMode()) options.headers['X-Streamient-Demo'] = '1';
	if (body && method !== 'GET') options.body = JSON.stringify(body);

	const res = await fetch(`${API}${path}`, options);
	if (handleDemoExpiredResponse(res)) throw new Error('Demo session expired');
	if (res.status === 401) return redirectToLogin();
	if (isLoginRedirect(res)) return redirectToLogin();
	if (!res.ok) {
		const payload = await res.json().catch(() => ({ error: res.statusText }));
		const err = new Error(payload.error || 'Request failed');
		Object.assign(err, payload);
		if (res.status === 429) {
			err.status = res.status;
			err.retryAfter = res.headers.get('Retry-After');
		}
		throw err;
	}
	return res.json();
}

// (pageshow bfcache handler removed — SPA handles navigation)

// SweetAlert2 confirm helper
async function confirmAction(title, text, confirmButtonText = 'Yes, do it', cancelButtonText = 'Cancel') {
	const { Swal } = await import('/static/js/vendor.js');
	const result = await Swal.fire({
		title,
		text,
		icon: 'warning',
		showCancelButton: true,
		confirmButtonColor: '#d33',
		confirmButtonText,
		cancelButtonText,
	});
	return result.isConfirmed;
}

async function showSuccess(title) {
	const { Swal } = await import('/static/js/vendor.js');
	Swal.fire({ title, icon: 'success', timer: 1500, showConfirmButton: false });
}

async function showError(message) {
	const { Swal } = await import('/static/js/vendor.js');
	Swal.fire({ title: 'Error', text: message, icon: 'error' });
}

// Current project
window.currentProjectId = null;

function setActiveProject(projectId) {
	currentProjectId = projectId;
	window.dispatchEvent(new CustomEvent('search-project-changed', { detail: { project_id: projectId || '' } }));
	document.querySelectorAll('.project-item').forEach((el) => {
		el.classList.toggle('active', el.dataset.id === projectId);
	});
}

function applyStreamientDemoItemScene() {
	if (!isStreamientDemoMode() || window.__streamientDemoItemSceneApplied) return;
	const scene = typeof __streamient_demo_scene === 'object' ? __streamient_demo_scene : null;
	if (!scene?.open_id || !scene.open_type || scene.path !== window.location.pathname) return;
	window.__streamientDemoItemSceneApplied = true;
	window.setTimeout(() => {
		if (scene.open_type === 'emails' && typeof window.openResultModal === 'function') {
			window.openResultModal({ _type: 'emails', id: scene.open_id });
			return;
		}
		if (typeof window.openItemModal === 'function') window.openItemModal(scene.open_type, scene.open_id);
	}, 0);
}

// Persistently highlight the row (name/dashboard or Notes/Memories/URLs/Emails)
// of the active project that matches the current page.
function setActiveSection(path) {
	var SECTION_PATHS = ['/notes', '/memories', '/urls', '/emails', '/activity', '/memory-health'];
	document.querySelectorAll('#project-list .section-active').forEach((el) => {
		el.classList.remove('section-active');
		el.querySelector('a[aria-current]')?.removeAttribute('aria-current');
	});
	var activeCard = document.querySelector('#project-list .project-item.active');
	if (!activeCard) return;
	if (path === '/dashboard') {
		var nameRow = activeCard.querySelector('.project-item-name-row');
		if (nameRow) nameRow.classList.add('section-active');
		return;
	}
	if (!path || SECTION_PATHS.indexOf(path) === -1) return;
	var selector = { '/memory-health': '[data-memory-health-link]', '/activity': '[data-activity-link]' }[path];
	var link = activeCard.querySelector(selector || '.project-item-section a[href="' + path + '"]');
	var section = link && link.closest('.project-item-section');
	if (section) section.classList.add('section-active');
	if (selector) link?.setAttribute('aria-current', 'page');
}

const conversationFile = /^(?:conversations(?:[-_]?\d+)?\.json|.+\.jsonl)$/i;

async function importFilesToProject(files, projectId) {
	if (isStreamientDemoMode()) return;
	if (!files || !files.length || !projectId) return;
	if (files.some(file => conversationFile.test(file.name))) return showError('Use Notes → Import → AI conversation to review these files locally.');
	var ok = 0;
	var fail = 0;
	for (var i = 0; i < files.length; i++) {
		var f = files[i];
		if (f.size === 0) continue;
		var fd = new FormData();
		fd.append('file', f);
		fd.append('project', projectId);
		try {
			var res = await fetch('/api/v1/notes/import', { method: 'POST', body: fd });
			if (res.ok) ok++;
			else fail++;
		} catch (e) {
			fail++;
		}
	}
	if (ok > 0) {
		showSuccess(ok + ' file' + (ok > 1 ? 's' : '') + ' imported as notes');
		refreshCounts();
	}
	if (fail > 0) showError(fail + ' file' + (fail > 1 ? 's' : '') + ' could not be imported');
}

// Load projects sidebar with counts
async function loadProjects() {
	try {
		const list = document.getElementById('project-list');
		if (!list) return;

		const res = await fetch(`/ajax/project-list?active=${currentProjectId || ''}`, demoFetchOptions());
		if (handleDemoExpiredResponse(res)) return;
		if (isLoginRedirect(res)) return redirectToLogin();
		const html = await res.text();
		list.innerHTML = html;

		list.querySelectorAll('.project-item').forEach((el) => {
			// Clicking project name -> SPA navigate to dashboard
			el.addEventListener('click', (e) => {
				if (e.target.closest('a')) return;
				navigateTo('/dashboard', { projectId: el.dataset.id });
			});

			// Intercept section links (Notes, Memories, URLs, Emails) — SPA navigate with project context
			el.querySelectorAll('.project-item-section a').forEach((link) => {
				link.addEventListener('click', (e) => {
					if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
					e.preventDefault();
					navigateTo(link.pathname, { projectId: el.dataset.id });
				});
			});

			if (isStreamientDemoMode()) return;

			// Drag-and-drop upload on project card
			var dragCount = 0;
			var overlay = el.querySelector('.project-drop-overlay');
			el.addEventListener('dragenter', (e) => {
				e.preventDefault();
				dragCount++;
				if (dragCount === 1 && overlay) overlay.classList.remove('d-none');
			});
			el.addEventListener('dragover', (e) => { e.preventDefault(); });
			el.addEventListener('dragleave', (e) => {
				e.preventDefault();
				dragCount--;
				if (dragCount <= 0) { dragCount = 0; if (overlay) overlay.classList.add('d-none'); }
			});
			el.addEventListener('drop', (e) => {
				e.preventDefault();
				dragCount = 0;
				if (overlay) overlay.classList.add('d-none');
				if (e.dataTransfer?.files?.length) {
					importFilesToProject(Array.from(e.dataTransfer.files), el.dataset.id);
				}
			});
		});

		if (!currentProjectId) {
			const first = list.querySelector('.project-item');
			if (first) {
				setActiveProject(first.dataset.id);
			}
		}

		setActiveSection(__currentRoute || window.location.pathname);
	} catch (err) {
		console.error('Failed to load projects:', err);
	}
}

// Load project overview into main content
async function loadProjectOverview(projectId) {
	const container = document.getElementById('project-overview');
	if (!container) return;

	try {
		const res = await fetch(`/ajax/project-overview/${projectId}`, demoFetchOptions());
		if (handleDemoExpiredResponse(res)) return;
		if (isLoginRedirect(res)) return redirectToLogin();
		if (!res.ok) throw new Error('Failed to load');
		const html = await res.text();
		container.innerHTML = html;

		// Intercept overview card links for SPA navigation
		container.querySelectorAll('.project-section-link').forEach((link) => {
			link.addEventListener('click', (e) => {
				e.preventDefault();
				const pid = link.dataset.project;
				if (pid) {
					currentProjectId = pid;
				}
				navigateTo(link.getAttribute('href'));
			});
		});

		container.querySelector('[data-project-delete]')?.addEventListener('click', (e) => {
			deleteProject(e.currentTarget.dataset.projectDelete);
		});

		container.querySelector('[data-project-delete-blocked]')?.addEventListener('click', (e) => {
			showError(e.currentTarget.dataset.deleteDisabledReason || 'Project cannot be deleted yet.');
		});

		const copyForwardingEmailBtn = container.querySelector('#copy-forwarding-email-btn');
		copyForwardingEmailBtn?.addEventListener('click', async () => {
			const value = copyForwardingEmailBtn.dataset.copyValue || container.querySelector('#project-forwarding-email')?.value || '';
			if (!value) return;
			try {
				await navigator.clipboard.writeText(value);
			} catch {
				const input = container.querySelector('#project-forwarding-email');
				input?.select();
				document.execCommand('copy');
			}
			showSuccess('Forwarding email copied');
		});
	} catch (err) {
		container.innerHTML = '<div class="text-danger">Failed to load project</div>';
		console.error('Failed to load project overview:', err);
	}
}

// Edit project
async function editProject(projectId) {
	await openProjectSettingsModal(projectId, 'details');
}

// Delete project
async function deleteProject(projectId) {
	const confirmed = await confirmAction('Delete Project', 'This will permanently delete this project and cannot be undone.');
	if (!confirmed) return;

	try {
		await api('DELETE', `/projects/${projectId}`);
		currentProjectId = null;
		await loadProjects();
		await navigateTo('/dashboard');
		showSuccess('Project deleted');
	} catch (err) {
		showError(err.message);
	}
}

// Project color picker options
const huebeeOptions = {
	notation: 'hex',
	hues: 12,
	saturations: 3,
	shades: 5,
	staticOpen: true,
	customColors: ['#C25', '#E62', '#EA0', '#19F', '#2D2', '#6c757d', '#333', '#F8F'],
};

const projectSettingsHuebeeOptions = {
	...huebeeOptions,
	staticOpen: false,
	setBGColor: '#project-settings-color-preview',
};

// New project — inline
document.getElementById('new-project-btn')?.addEventListener('click', async () => {
	const { Swal, Huebee } = await import('/static/js/vendor.js');
	let selectedColor = '#6c757d';
	const { value: formValues } = await Swal.fire({
		title: 'New Project',
		html: `
			<input id="swal-name" class="swal2-input" placeholder="Project name">
			<div class="mt-3"><label class="form-label">Color</label><div id="swal-color-container"><input id="swal-color" value="${selectedColor}"></div></div>
		`,
		showCancelButton: true,
		focusConfirm: false,
		didOpen: () => {
			const colorInput = document.getElementById('swal-color');
			const hueb = new Huebee(colorInput, huebeeOptions);
			hueb.on('change', (color) => { selectedColor = color; });
		},
		preConfirm: () => {
			const name = document.getElementById('swal-name').value.trim();
			if (!name) { Swal.showValidationMessage('Name is required'); return false; }
			return { name, color: selectedColor };
		},
	});
	if (formValues) {
		await api('POST', '/projects', formValues);
		loadProjects();
	}
});

// Logout
async function logout() {
	if (window.__sections?.batch?.confirmLeave && !await window.__sections.batch.confirmLeave()) return;
	fetch('/logout', { method: 'POST' }).then(() => (window.location.href = '/login'));
}

// ── SPA Router ──

var __currentRoute = null;
var __spaIndex = history.state?.spaIndex || 0;
var __navigation = null;

var ROUTES = {
	'/search': { section: 'search', title: 'Search results', partial: '/ajax/section/search' },
	'/dashboard': { section: 'dashboard', title: 'Dashboard', partial: '/ajax/section/dashboard' },
	'/notes': { section: 'notes', title: 'Notes', partial: '/ajax/section/notes', batch: true },
	'/memories': { section: 'memories', title: 'Memories', partial: '/ajax/section/memories', batch: true },
	'/urls': { section: 'urls', title: 'URLs', partial: '/ajax/section/urls', batch: true },
	'/emails': { section: 'emails', title: 'Emails', partial: '/ajax/section/emails', batch: true },
	'/activity': { section: 'activity', title: 'Activity', partial: '/ajax/section/activity' },
	'/memory-health': { section: 'memoryHealth', title: 'Memory Health', partial: '/ajax/section/memory-health' },
	'/trash': { section: 'trash', title: 'Trash', partial: '/ajax/section/trash' },
	'/settings': { title: 'Profile', partial: '/ajax/section/settings/profile' },
	'/settings/profile': { title: 'Profile', partial: '/ajax/section/settings/profile' },
	'/settings/security': { title: 'Security', partial: '/ajax/section/settings/security' },
	'/settings/team': { title: 'My Team', partial: '/ajax/section/settings/team' },
	'/settings/tokens': { title: 'API Tokens', partial: '/ajax/section/settings/tokens' },
	'/settings/byo-ai': { title: 'AI', partial: '/ajax/section/settings/byo-ai' },
	'/settings/white-label': { title: 'White-label', partial: '/ajax/section/settings/white-label' },
	'/settings/typesense': { title: 'Search', partial: '/ajax/section/settings/typesense' },
	'/settings/usage': { title: 'Usage', partial: '/ajax/section/settings/usage' },
	'/settings/export': { title: 'Export', partial: '/ajax/section/settings/export' },
	'/settings/activity-logs': { title: 'Activity Logs', partial: '/ajax/section/settings/activity-logs' },
	'/settings/subscription': { title: 'Subscription', partial: '/ajax/section/settings/subscription' },
};

function shouldHideChatSidebar(path) {
	return path === '/graph' || path === '/activity' || path === '/memory-health' || path === '/settings' || path.indexOf('/settings/') === 0;
}

function syncLayoutForPath(path) {
	document.body.classList.toggle('st-no-chat-sidebar', shouldHideChatSidebar(path));
	document.querySelector('[data-product-updates-nav]')?.classList.toggle('active', path === '/news');
	document.querySelector('[data-streamient-projects-nav]')?.classList.toggle('active', path !== '/graph' && path !== '/news');
}

// Dashboard section — managed here since it depends on app.js functions
window.__sections = window.__sections || {};
window.__sections.dashboard = {
	mount: function () {
		if (currentProjectId) loadProjectOverview(currentProjectId);
		setupOverviewDropZone();
	},
	unmount: function () {},
};

function setupOverviewDropZone() {
	if (isStreamientDemoMode()) return;
	var zone = document.getElementById('project-overview');
	if (!zone || zone.__dropBound) return;
	zone.__dropBound = true;
	var overlay = zone.querySelector('.project-drop-overlay');
	var dragCount = 0;
	zone.addEventListener('dragenter', function (e) {
		e.preventDefault();
		dragCount++;
		if (dragCount === 1 && overlay) overlay.classList.remove('d-none');
	});
	zone.addEventListener('dragover', function (e) { e.preventDefault(); });
	zone.addEventListener('dragleave', function (e) {
		e.preventDefault();
		dragCount--;
		if (dragCount <= 0) { dragCount = 0; if (overlay) overlay.classList.add('d-none'); }
	});
	zone.addEventListener('drop', function (e) {
		e.preventDefault();
		dragCount = 0;
		if (overlay) overlay.classList.add('d-none');
		if (e.dataTransfer?.files?.length && currentProjectId) {
			importFilesToProject(Array.from(e.dataTransfer.files), currentProjectId);
		}
	});
}

function executeScripts(container) {
	var scripts = container.querySelectorAll('script');
	scripts.forEach(function (old) {
		var el = document.createElement('script');
		Array.from(old.attributes).forEach(function (attr) {
			el.setAttribute(attr.name, attr.value);
		});
		if (!old.src) el.textContent = old.textContent;
		old.parentNode.replaceChild(el, old);
	});
}

function unmountCurrent() {
	if (!__currentRoute) return;
	var route = ROUTES[__currentRoute];
	if (!route) return;
	if (route.batch && window.__sections?.batch) window.__sections.batch.unmount();
	if (route.section && window.__sections?.[route.section]) window.__sections[route.section].unmount();
}

function mountCurrent(path) {
	var route = ROUTES[path];
	if (!route) return;
	__currentRoute = path;
	setActiveSection(path);
	if (route.section && window.__sections?.[route.section]) window.__sections[route.section].mount();
	if (route.batch && window.__sections?.batch) window.__sections.batch.mount();
}

function isSettingsPath(path) {
	return path === '/settings' || path.indexOf('/settings/') === 0;
}

async function ensureBootstrapModal() {
	if (window.BsModal) return window.BsModal;
	var vendor = await import('/static/js/vendor.js');
	window.BsModal = vendor.Modal;
	return window.BsModal;
}

function renderSettingsLoading() {
	return '<div class="text-center py-5 text-muted"><span class="spinner-border spinner-border-sm me-2"></span><span>Loading settings...</span></div>';
}

function renderProjectSettingsLoading() {
	return '<div class="text-center py-5 text-muted"><span class="spinner-border spinner-border-sm me-2"></span><span>Loading project settings...</span></div>';
}

var __currentProjectSettingsId = null;
var __currentProjectSettingsTab = 'details';

function setProjectSettingsTab(bodyEl, tab) {
	var selected = tab || 'details';
	__currentProjectSettingsTab = selected;
	bodyEl.querySelectorAll('[data-project-settings-tab]').forEach(function (button) {
		button.classList.toggle('active', button.dataset.projectSettingsTab === selected);
	});
	bodyEl.querySelectorAll('[data-project-settings-pane]').forEach(function (pane) {
		pane.classList.toggle('d-none', pane.dataset.projectSettingsPane !== selected);
	});
}

async function loadProjectSettingsBody(projectId, tab) {
	var bodyEl = document.getElementById('project-settings-modal-body');
	if (!bodyEl) return;
	bodyEl.innerHTML = renderProjectSettingsLoading();
	try {
		var res = await fetch(`/ajax/project-settings/${projectId}`);
		if (isLoginRedirect(res)) return redirectToLogin();
		var html = await res.text();
		if (!res.ok) throw new Error(html || 'Failed to load project settings');
		bodyEl.innerHTML = html;
		makeAvatar.refresh(bodyEl);
		executeScripts(bodyEl);
		bindProjectSettingsModal(projectId, tab || __currentProjectSettingsTab || 'details');
	} catch (err) {
		console.error('Project settings modal error:', err);
		bodyEl.innerHTML = '<div class="alert alert-danger mb-0">Failed to load project settings.</div>';
	}
}

async function openProjectSettingsModal(projectId, tab) {
	var modalEl = document.getElementById('projectSettingsModal');
	var titleEl = document.getElementById('projectSettingsModalLabel');
	if (!modalEl) return;
	__currentProjectSettingsId = projectId;
	__currentProjectSettingsTab = tab || 'details';
	if (titleEl) titleEl.textContent = 'Project settings';
	var Modal = await ensureBootstrapModal();
	Modal.getOrCreateInstance(modalEl, { backdrop: 'static', keyboard: false }).show();
	await loadProjectSettingsBody(projectId, __currentProjectSettingsTab);
}

function refreshProjectSettingsIfOpen(tab) {
	var modalEl = document.getElementById('projectSettingsModal');
	if (!modalEl || !modalEl.classList.contains('show') || !__currentProjectSettingsId) return;
	loadProjectSettingsBody(__currentProjectSettingsId, tab || __currentProjectSettingsTab);
}

function projectSelector(projectId) {
	return String(projectId || '').replace(/["\\]/g, '\\$&');
}

function updateProjectDetailsInDom(projectId, name, color) {
	var selector = projectSelector(projectId);
	document.querySelectorAll(`.project-item[data-id="${selector}"]`).forEach(function (item) {
		var nameEl = item.querySelector('.project-item-name');
		var colorEl = item.querySelector('.project-color');
		if (nameEl) nameEl.textContent = name;
		if (colorEl) colorEl.style.background = color;
	});

	var overview = document.getElementById('project-overview');
	if (overview) {
		var overviewName = overview.querySelector('.project-overview-name');
		var overviewColor = overview.querySelector('.project-overview-color');
		if (overviewName) overviewName.textContent = name;
		if (overviewColor) overviewColor.style.background = color;
	}
}

function bindProjectSettingsModal(projectId, activeTab) {
	var bodyEl = document.getElementById('project-settings-modal-body');
	if (!bodyEl) return;

	var colorInput = bodyEl.querySelector('#project-settings-color');
	var colorPreview = bodyEl.querySelector('#project-settings-color-preview');
	var projectColorHuebee = null;
	var projectColorHuebeeInit = null;

	function isHexColor(value) {
		return /^#[0-9a-f]{6}$/i.test(value || '');
	}

	function setProjectColorControls(color) {
		if (!color) return;
		if (colorPreview) colorPreview.style.background = color;
		if (colorInput) colorInput.value = color;
		if (projectColorHuebee && isHexColor(color)) projectColorHuebee.setColor(color);
	}

	async function openProjectColorPicker() {
		if (!colorInput) return;
		if (!projectColorHuebeeInit) {
			projectColorHuebeeInit = import('/static/js/vendor.js').then(function ({ Huebee }) {
				projectColorHuebee = new Huebee(colorInput, projectSettingsHuebeeOptions);
				colorInput.__projectSettingsHuebee = projectColorHuebee;
				projectColorHuebee.on('change', function (color) {
					setProjectColorControls(color);
				});
				return projectColorHuebee;
			});
		}
		var hueb = await projectColorHuebeeInit;
		if (isHexColor(colorInput.value.trim())) hueb.setColor(colorInput.value.trim());
		hueb.open();
	}

	bodyEl.querySelectorAll('[data-project-settings-tab]').forEach(function (button) {
		button.addEventListener('click', function () {
			setProjectSettingsTab(bodyEl, button.dataset.projectSettingsTab);
		});
	});
	setProjectSettingsTab(bodyEl, activeTab || 'details');

	bodyEl.querySelectorAll('[data-obsidian-connection-id]').forEach(function (item) {
		var connectionId = item.dataset.obsidianConnectionId;
		var requestButton = item.querySelector('[data-obsidian-request-sync]');
		var editButton = item.querySelector('[data-obsidian-edit]');
		var conflictsButton = item.querySelector('[data-obsidian-conflicts]');
		var toggleButton = item.querySelector('[data-obsidian-toggle]');
		var removeButton = item.querySelector('[data-obsidian-remove]');
		var enabledBadge = item.querySelector('[data-obsidian-enabled]');

		requestButton?.addEventListener('click', async function () {
			requestButton.disabled = true;
			try {
				await api('POST', `/obsidian/connections/${connectionId}/request-sync`);
				showSuccess('Sync requested. It will start when an Obsidian device is online.');
			} catch (err) {
				showError(err.message || 'Could not request sync');
			} finally {
				requestButton.disabled = false;
			}
		});

		editButton?.addEventListener('click', async function () {
			var currentFolder = item.querySelector('[data-obsidian-folder]')?.textContent?.trim() || 'Streamient';
			var result = await Swal.fire({
				title: 'Obsidian sync settings',
				input: 'text',
				inputLabel: 'Folder for Streamient-created notes',
				inputValue: currentFolder,
				showCancelButton: true,
				confirmButtonText: 'Save',
				inputValidator: function (value) { return value?.trim() ? undefined : 'Folder is required'; },
			});
			if (!result.isConfirmed) return;
			try {
				var response = await api('PATCH', `/obsidian/connections/${connectionId}`, { streamient_folder: result.value.trim() });
				var folder = item.querySelector('[data-obsidian-folder]');
				if (folder) folder.textContent = response.connection.streamient_folder;
				showSuccess('Obsidian sync settings saved');
			} catch (err) {
				showError(err.message || 'Could not save settings');
			}
		});

		conflictsButton?.addEventListener('click', async function () {
			conflictsButton.disabled = true;
			try {
				var response = await api('GET', `/obsidian/connections/${connectionId}/conflicts?limit=100`);
				var lines = (response.conflicts || []).map(function (conflict) {
					var date = window.StreamientDateFormat?.formatLocale(conflict.modified_at, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) || conflict.modified_at;
					return `${date} · ${conflict.path} · ${conflict.conflict_reason || 'Conflict'}`;
				});
				await Swal.fire({ title: 'Obsidian conflict history', text: lines.length ? `${lines.join('\n')}\n\nLosing file revisions remain downloadable through the API for 30 days.` : 'No conflicts recorded.', confirmButtonText: 'Close' });
			} catch (err) {
				showError(err.message || 'Could not load conflict history');
			} finally {
				conflictsButton.disabled = false;
			}
		});

		toggleButton?.addEventListener('click', async function () {
			var enabled = item.dataset.obsidianConnectionEnabled === 'true';
			if (enabled) {
				var result = await Swal.fire({ title: 'Disconnect this vault?', text: 'Synchronization stops. Existing Streamient knowledge remains.', icon: 'warning', showCancelButton: true, confirmButtonText: 'Disconnect' });
				if (!result.isConfirmed) return;
			}
			toggleButton.disabled = true;
			try {
				var response = await api('PATCH', `/obsidian/connections/${connectionId}`, { enabled: !enabled });
				var nextEnabled = Boolean(response.connection.enabled);
				item.dataset.obsidianConnectionEnabled = String(nextEnabled);
				toggleButton.title = nextEnabled ? 'Disconnect' : 'Enable';
				if (enabledBadge) {
					enabledBadge.textContent = nextEnabled ? 'Enabled' : 'Disconnected';
					enabledBadge.classList.toggle('bg-success', nextEnabled);
					enabledBadge.classList.toggle('bg-secondary', !nextEnabled);
				}
				showSuccess(nextEnabled ? 'Obsidian sync enabled' : 'Obsidian vault disconnected');
			} catch (err) {
				showError(err.message || 'Could not update connection');
			} finally {
				toggleButton.disabled = false;
			}
		});

		removeButton?.addEventListener('click', async function () {
			var result = await Swal.fire({ title: 'Remove Obsidian connection?', text: 'This removes the encrypted vault mirror, sync history, and attachments. Existing Streamient Notes and Memories remain.', icon: 'warning', showCancelButton: true, confirmButtonColor: '#d33', confirmButtonText: 'Remove connection' });
			if (!result.isConfirmed) return;
			removeButton.disabled = true;
			try {
				await api('DELETE', `/obsidian/connections/${connectionId}`);
				var list = item.closest('#obsidian-connections-list');
				item.remove();
				if (list && !list.querySelector('[data-obsidian-connection-id]')) {
					var template = bodyEl.querySelector('#obsidian-empty-connection-template');
					if (template?.content) list.replaceWith(template.content.cloneNode(true));
				}
				showSuccess('Obsidian connection removed');
			} catch (err) {
				removeButton.disabled = false;
				showError(err.message || 'Could not remove connection');
			}
		});
	});

	if (colorInput) {
		colorInput.addEventListener('input', function () {
			setProjectColorControls(colorInput.value.trim());
		});
		colorInput.addEventListener('click', openProjectColorPicker);
		colorInput.addEventListener('focus', openProjectColorPicker);
	}

	var detailsForm = bodyEl.querySelector('#project-details-form');
	detailsForm?.addEventListener('submit', async function (e) {
		e.preventDefault();
		var name = bodyEl.querySelector('#project-settings-name')?.value.trim();
		var color = bodyEl.querySelector('#project-settings-color')?.value.trim();
		if (!name) return showError('Name is required');
		if (!isHexColor(color)) return showError('Color must be a valid hex value.');
		try {
			var result = await api('PUT', `/projects/${projectId}`, { name, color });
			var project = result.project || { _id: projectId, name, color };
			updateProjectDetailsInDom(project._id || projectId, project.name, project.color);
			setProjectColorControls(project.color);
			showSuccess('Project updated');
		} catch (err) {
			showError(err.message);
		}
	});

	var emailFilterForm = bodyEl.querySelector('#project-email-filter-form');
	emailFilterForm?.addEventListener('submit', async function (e) {
		e.preventDefault();
		var email_filter = bodyEl.querySelector('#project-settings-email-filter')?.value || '';
		try {
			await api('PUT', `/projects/${projectId}`, { email_filter });
			showSuccess('Email filter saved');
		} catch (err) {
			showError(err.message);
		}
	});

	var applyEmailFilterBtn = bodyEl.querySelector('#project-email-filter-apply-btn');
	var applyEmailFilterModalEl = bodyEl.querySelector('#project-email-filter-apply-modal');
	var applyEmailFilterStatus = bodyEl.querySelector('#project-email-filter-apply-status');
	var applyEmailFilterDetail = bodyEl.querySelector('#project-email-filter-apply-detail');
	var applyEmailFilterSpinner = bodyEl.querySelector('#project-email-filter-apply-spinner');
	var applyEmailFilterProcessed = bodyEl.querySelector('#project-email-filter-apply-processed');
	var applyEmailFilterMoved = bodyEl.querySelector('#project-email-filter-apply-moved');
	var applyEmailFilterClose = bodyEl.querySelector('#project-email-filter-apply-close');

	function renderEmailFilterApplyModal(state) {
		if (applyEmailFilterStatus) applyEmailFilterStatus.textContent = state.status || 'Applying filters';
		if (applyEmailFilterDetail) applyEmailFilterDetail.textContent = state.detail || '';
		if (applyEmailFilterProcessed) applyEmailFilterProcessed.textContent = state.processed || 0;
		if (applyEmailFilterMoved) applyEmailFilterMoved.textContent = state.moved || 0;
		if (applyEmailFilterSpinner) applyEmailFilterSpinner.classList.toggle('d-none', !state.running);
		if (applyEmailFilterClose) applyEmailFilterClose.disabled = Boolean(state.running);
	}

	applyEmailFilterBtn?.addEventListener('click', async function () {
		var email_filter = bodyEl.querySelector('#project-settings-email-filter')?.value || '';
		var originalHtml = applyEmailFilterBtn.innerHTML;
		applyEmailFilterBtn.disabled = true;
		applyEmailFilterBtn.innerHTML = kkIcon('sync', 'me-1') + 'Applying...';
		renderEmailFilterApplyModal({
			status: 'Saving filter',
			detail: 'Preparing project inbox and label scan.',
			processed: 0,
			moved: 0,
			running: true,
		});
		try {
			if (applyEmailFilterModalEl) {
				var Modal = await ensureBootstrapModal();
				Modal.getOrCreateInstance(applyEmailFilterModalEl).show();
			}
			await api('PUT', `/projects/${projectId}`, { email_filter });
			renderEmailFilterApplyModal({
				status: 'Applying filters',
				detail: 'Checking project inbox and labeled emails.',
				processed: 0,
				moved: 0,
				running: true,
			});
			var response = await api('POST', `/projects/${projectId}/email-filter/apply`, {});
			var result = response.result || {};
			var configured = result.filter_configured !== false;
			renderEmailFilterApplyModal({
				status: configured ? 'Filters applied' : 'No filters configured',
				detail: configured ? 'Matching emails moved to trash.' : 'Add and save at least one filter rule.',
				processed: result.processed || 0,
				moved: result.moved || 0,
				running: false,
			});
			refreshCounts();
			loadTrashCount();
			showSuccess('Moved ' + (result.moved || 0) + ' email' + (result.moved === 1 ? '' : 's'));
		} catch (err) {
			renderEmailFilterApplyModal({
				status: 'Apply failed',
				detail: err.message || 'Email filter apply failed',
				processed: 0,
				moved: 0,
				running: false,
			});
			showError(err.message);
		} finally {
			applyEmailFilterBtn.disabled = false;
			applyEmailFilterBtn.innerHTML = originalHtml;
		}
	});

	var copyForwardingEmailBtn = bodyEl.querySelector('#project-settings-copy-forwarding-email');
	copyForwardingEmailBtn?.addEventListener('click', async function () {
		var value = copyForwardingEmailBtn.dataset.copyValue || bodyEl.querySelector('#project-settings-forwarding-email')?.value || '';
		if (!value) return;
		try {
			await navigator.clipboard.writeText(value);
		} catch {
			var input = bodyEl.querySelector('#project-settings-forwarding-email');
			input?.select();
			document.execCommand('copy');
		}
		showSuccess('Forwarding email copied');
	});
}


var __settingsRequestVersion = 0;
document.getElementById('settingsModal')?.addEventListener('hide.bs.modal', function () {
	__settingsRequestVersion++;
	// Bootstrap also omits .show while the dialog is opening.
	const panel = this.querySelector('.subscription-panel');
	if (panel) panel.inert = true;
});

async function openSettingsModal(path) {
	if (isStreamientDemoMode()) return navigateTo('/dashboard');
	var route = ROUTES[path] || ROUTES['/settings/profile'];
	if (!route || !isSettingsPath(path)) {
		window.location.href = path;
		return;
	}

	var modalEl = document.getElementById('settingsModal');
	var bodyEl = document.getElementById('settings-modal-body');
	var titleEl = document.getElementById('settingsModalLabel');
	if (!modalEl || !bodyEl || !titleEl) {
		window.location.href = path;
		return;
	}

	var requestVersion = ++__settingsRequestVersion;
	var Modal = await ensureBootstrapModal();
	if (requestVersion !== __settingsRequestVersion) return;

	// Avoid stacking modals: if the project-settings modal is open (e.g. an
	// "Upgrade to Pro" link was clicked inside it), close it first.
	var projModalEl = document.getElementById('projectSettingsModal');
	if (projModalEl && projModalEl.classList.contains('show')) {
		Modal.getInstance(projModalEl)?.hide();
	}

	titleEl.textContent = 'Settings';
	bodyEl.innerHTML = renderSettingsLoading();
	Modal.getOrCreateInstance(modalEl, { backdrop: 'static', keyboard: false }).show();

	const pending = path === '/settings/subscription' && document.getElementById('signup-verification');
	try {
		var res = await fetch(route.partial);
		if (isLoginRedirect(res)) return redirectToLogin();
		if (!res.ok) throw new Error('Failed to load settings');

		var html = await res.text();
		if (requestVersion !== __settingsRequestVersion) return;
		if (pending && !pending.isConnected) return openSettingsModal(path);
		bodyEl.innerHTML = html;
		makeAvatar.refresh(bodyEl);
		executeScripts(bodyEl);
		window.streamientTracking?.settingsView(path, bodyEl);
	} catch (err) {
		if (requestVersion !== __settingsRequestVersion) return;
		if (pending && !pending.isConnected) return openSettingsModal(path);
		console.error('Settings modal error:', err);
		bodyEl.innerHTML = '<div class="alert alert-danger mb-0">Failed to load settings.</div>';
	}
}

window.openSettingsModal = openSettingsModal;

async function navigateTo(path, opts) {
	opts = opts || {};
	if (isStreamientDemoMode() && isSettingsPath(path)) path = '/dashboard';
	if (isSettingsPath(path) && !opts.popstate) {
		await openSettingsModal(path);
		return;
	}
	var route = ROUTES[path];
	if (!route) {
		window.location.href = path;
		return;
	}
	if (__navigation && !__navigation.signal.aborted) return false;
	const index = history.state?.spaIndex;
	// Let history follow the newest entry. A canceled link must clear its pending search.
	const superseded = opts.popstate ? undefined : false;
	const request = new AbortController();
	__navigation = request;
	const stale = () => request.signal.aborted || history.state?.spaIndex !== index;
	const pageContent = document.getElementById('page-content');

	try {
		if (window.__sections?.batch?.confirmLeave && !await window.__sections.batch.confirmLeave(opts.popstate)) return false;
		if (stale()) return superseded;
		if (typeof window.dismissChatResults === 'function') window.dismissChatResults();
		pageContent.style.opacity = '0.5';

		var res = await fetch(route.partial, demoFetchOptions({ signal: request.signal }));
		if (stale()) return superseded;
		if (handleDemoExpiredResponse(res)) return;
		if (isLoginRedirect(res)) return redirectToLogin();
		if (!res.ok) throw new Error('Failed to load section');

		var html = await res.text();
		if (stale()) return superseded;
		// A delete can start while the next section is loading.
		if (window.__sections?.batch?.confirmLeave && !await window.__sections.batch.confirmLeave()) return false;
		if (stale()) return superseded;
		unmountCurrent();
		if (opts.projectId) setActiveProject(opts.projectId);
		syncLayoutForPath(path);
		pageContent.innerHTML = html;
		makeAvatar.refresh(pageContent);

		executeScripts(pageContent);
		mountCurrent(path);
		// Back can restore a pending Subscription response after another tab confirmed.
		if (route.refreshBilling) void route.refreshBilling(pageContent);

		document.title = route.title + ' — Streamient';

		if (!opts.popstate) {
			var qs = '';
			if (currentProjectId) qs = '?g=' + JSURL.stringify({ project_id: currentProjectId });
			history.pushState({ spaPath: path, spaIndex: ++__spaIndex }, '', path + qs);
		}
		window.streamientTracking?.pageview(path);
	} catch (err) {
		if (stale()) return superseded;
		if (err.code === 'signup_reauth') return false;
		console.error('Navigation error:', err);
		window.location.href = path === '/activity' && (opts.projectId || currentProjectId)
			? path + '?g=' + JSURL.stringify({ project_id: opts.projectId || currentProjectId })
			: path;
	} finally {
		if (__navigation === request) {
			pageContent.style.opacity = '';
			__navigation = null;
		}
	}
}

window.navigateTo = navigateTo;

// Popstate for back/forward
var traversing = false;
window.addEventListener('popstate', async function (e) {
	var state = e.state;
	if (traversing) return;
	if (state?.spaPath) __navigation?.abort();
	traversing = true;
	try {
		while (state?.spaPath) {
			if (state.spaPath === __currentRoute && (state.productNewsReturn || state.spaIndex === __spaIndex)) return;
			const g = new URLSearchParams(window.location.search).get('g');
			const moved = await navigateTo(state.spaPath, { popstate: true, projectId: g && JSURL.tryParse(g, {}).project_id });
			const latest = history.state;
			if (!latest?.spaPath || latest.spaIndex === __spaIndex) return;
			// Keep deleting still applies if the final batch has already removed its guard.
			if (moved === false) return history.go(latest.spaIndex == null ? 1 : __spaIndex - latest.spaIndex);
			if (latest.spaIndex === state.spaIndex) {
				__spaIndex = state.spaIndex || 0;
				return;
			}
			state = latest;
		}
	} finally {
		traversing = false;
	}
});

// Global link interception for SPA routes
document.addEventListener('click', async function (e) {
	var accountSwitchLink = e.target.closest('.account-switch-link');
	if (accountSwitchLink) {
		e.preventDefault();
		var tenantId = accountSwitchLink.dataset.tenantId;
		if (!tenantId) return;
		if (window.__sections?.batch?.confirmLeave && !await window.__sections.batch.confirmLeave()) return;
		api('POST', '/account/switch', { tenant_id: tenantId })
			.then(function () {
				window.location.href = '/dashboard';
			})
			.catch(function (err) {
				showError(err.message);
			});
		return;
	}

	if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey) return;
	var link = e.target.closest('a[href]');
	if (!link || link.target === '_blank') return;
	if (link.classList.contains('st-navbtn') || link.classList.contains('navbar-brand')) return;
	var href = link.getAttribute('href');
	if (!href || href.startsWith('http') || href.startsWith('#') || href.startsWith('javascript')) return;
	var pathname = href.split('?')[0];
	if (ROUTES[pathname]) {
		e.preventDefault();
		if (isSettingsPath(pathname)) {
			openSettingsModal(pathname);
			return;
		}
		var g = new URL(link.href).searchParams.get('g');
		navigateTo(pathname, { projectId: g && JSURL.tryParse(g, {}).project_id });
	}
});

// Init
function getCurrentTheme() {
	return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function setTheme(theme) {
	const next = theme === 'light' ? 'light' : 'dark';
	document.documentElement.setAttribute('data-theme', next);
	document.documentElement.setAttribute('data-bs-theme', next);
	try { localStorage.setItem('st-theme', next); } catch (e) {}
	window.dispatchEvent(new CustomEvent('st-theme-change', { detail: { theme: next } }));
}

function initThemeToggle() {
	const btn = document.getElementById('theme-toggle');
	if (!btn) return;
	btn.addEventListener('click', (e) => {
		e.preventDefault();
		setTheme(getCurrentTheme() === 'light' ? 'dark' : 'light');
	});
}

function initMobileBetaModal() {
	var modal = document.getElementById('mobileBetaModal');
	var body = document.getElementById('mobile-beta-modal-body');
	if (!modal || !body) return;
	var loaded = false;
	var loading = false;

	modal.addEventListener('show.bs.modal', async function () {
		if (loaded || loading) return;
		loading = true;
		var loadingElement = body.querySelector('.st-mobile-beta-loading');
		var errorElement = body.querySelector('.st-mobile-beta-error');
		loadingElement?.classList.remove('d-none');
		errorElement?.classList.add('d-none');

		try {
			var response = await fetch('/ajax/mobile-apps');
			if (response.status === 401 || isLoginRedirect(response)) return redirectToLogin();
			if (!response.ok) throw new Error('Failed to load mobile app details');
			body.innerHTML = await response.text();
			loaded = true;
		} catch (err) {
			console.error('Mobile app modal error:', err);
			loadingElement?.classList.add('d-none');
			errorElement?.classList.remove('d-none');
		} finally {
			loading = false;
		}
	});
}

document.addEventListener('DOMContentLoaded', async () => {
	initThemeToggle();
	const resend = document.getElementById('resend-verification');
	if (resend) {
		const deadline = document.querySelector('#signup-verification time');
		const expires = new Date(deadline.dateTime);
		deadline.textContent = expires.toLocaleString();
		const banner = document.getElementById('signup-verification');
		const token = document.querySelector('meta[name="csrf-token"]');
		const refreshBilling = async (root = document) => {
			const panels = [...root.querySelectorAll('.subscription-panel')].filter(panel => !panel.inert && panel.querySelector('.subscription-confirmation'));
			if (!panels.length) return;
			for (const panel of panels) {
				panel.querySelector('.subscription-confirmation').textContent = 'Email confirmed. Loading your subscription…';
				panel.querySelector('.retry-subscription').hidden = true;
			}
			try {
				const response = await fetch(ROUTES['/settings/subscription'].partial, { signal: AbortSignal.timeout(15000) });
				const updated = response.ok && new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('.subscription-panel');
				if (!updated || updated.querySelector('.subscription-confirmation')) throw new Error('Subscription unavailable');
				for (const panel of panels) {
					if (!panel.isConnected || panel.inert) continue;
					panel.replaceChildren(...updated.cloneNode(true).childNodes);
					executeScripts(panel);
				}
			} catch {
				for (const panel of panels) {
					const retry = panel.querySelector('.retry-subscription');
					if (!retry) continue;
					panel.querySelector('.subscription-confirmation').textContent = 'Email confirmed. Could not load your subscription.';
					retry.hidden = false;
					retry.onclick = () => refreshBilling(root);
				}
			}
		};
		// Confirmation replaces the browser session. Never carry a draft into a different workspace.
		const refresh = async () => {
			const session = await api('GET', '/signup/session');
			if (session.pending) return;
			if (session.user_id !== __user_id || session.host_id !== __host_id) return redirectToLogin();
			delete token.signupError;
			token.content = session.csrf_token;
			document.querySelectorAll('input[name="_csrf"]').forEach(input => { input.value = token.content; });
			document.getElementById('new-project-btn')?.classList.toggle('d-none', !session.can_create_project);
			const projectLimit = document.getElementById('project-limit-link');
			projectLimit?.classList.toggle('d-none', session.can_create_project);
			projectLimit?.classList.toggle('d-block', !session.can_create_project);
			const billingAction = document.getElementById('billing-action');
			if (billingAction) {
				document.getElementById('billing-action-label').textContent = session.billing_action_label;
				billingAction.classList.toggle('d-none', !session.billing_action_label);
				billingAction.classList.toggle('btn-warning', session.billing_action_highlighted);
				billingAction.classList.toggle('btn-outline-warning', !session.billing_action_highlighted);
			}
			if (window.__kkSocket) {
				window.__kkSocket.auth.token = session.socket_token;
				window.__kkSocket.connect();
			}
			clearTimeout(timer);
			window.removeEventListener('focus', checkSession);
			document.removeEventListener('visibilitychange', checkSession);
			banner.remove();
			ROUTES['/settings/subscription'].refreshBilling = refreshBilling;
			void refreshBilling();
		};
		const checkSession = () => {
			if (document.hidden || token.signupRefresh) return;
			token.signupRefresh = refresh().finally(() => { delete token.signupRefresh; });
			token.signupRefresh.catch(async err => {
				if (err.code !== 'signup_reauth') return console.error('Could not refresh signup status', err);
				if (!document.querySelector('.modal.show')) return;
				const { Swal } = await import('/static/js/vendor.js');
				const result = await Swal.fire({ title: 'Sign in again', text: err.message, confirmButtonText: 'Open login', showCancelButton: true });
				if (result.isConfirmed) window.open('/login?confirmation=required', '_blank', 'noopener');
			});
		};
		const timer = setTimeout(checkSession, Math.max(0, expires - Date.now()));
		window.addEventListener('focus', checkSession);
		document.addEventListener('visibilitychange', checkSession);
		resend.addEventListener('click', async () => {
			resend.disabled = true;
			try {
				const result = await api('POST', '/signup/resend');
				if (!result) return;
				document.getElementById('signup-delivery-failed')?.remove();
				showSuccess(result.message);
			} catch (err) {
				showError(err.message);
			} finally {
				resend.disabled = false;
			}
		});
	}
	if (!isStreamientDemoMode()) initMobileBetaModal();
	const params = new URLSearchParams(window.location.search);
	const g = params.get('g');
	const hasExplicitProject = !!(g && JSURL.tryParse(g, {}).project_id);
	if (isStreamientDemoMode() && __streamient_demo_scene?.project_id) {
		currentProjectId = __streamient_demo_scene.project_id;
	} else if (hasExplicitProject) {
		currentProjectId = JSURL.tryParse(g, {}).project_id;
	}
	await loadProjects();
	loadTrashCount();

	// Mount initial section for SPA
	var path = window.location.pathname;
	syncLayoutForPath(path);
	if (path === '/news') {
		history.replaceState({ productNewsDirect: true }, '');
		mountCurrent('/dashboard');
	} else if (ROUTES[path]) {
		const initialUrl = path === '/activity' && !hasExplicitProject && currentProjectId
			? path + '?g=' + JSURL.stringify({ project_id: currentProjectId })
			: undefined;
		history.replaceState({ spaPath: path, spaIndex: __spaIndex }, '', initialUrl);
		mountCurrent(path);
	}

	if (typeof initResultModalHandlers === 'function') initResultModalHandlers();
	applyStreamientDemoItemScene();
	if (typeof initChat === 'function') initChat();

	// ── Socket.IO: live count updates ──
	if (!isStreamientDemoMode() && typeof io === 'function' && typeof __host_id === 'string' && __host_id && typeof __socket_token === 'string' && __socket_token) {
		const socket = io(__ws_url || undefined, { 'transports': ['websocket'], 'reconnection': true, 'autoConnect': true, 'timeout': 40000, 'withCredentials': true, 'auth': { 'token': __socket_token }, 'reconnectionAttempts': 50, 'reconnectionDelay': 1000, 'reconnectionDelayMax': 10000, 'forceNew': false });
		window.__kkSocket = socket;
		socket.on('connect', () => {
			socket.emit('subscribe', `tenant:${__host_id}`, __user_id, __host_id, 'web');
			window.dispatchEvent(new CustomEvent('email-counts:socket-ready'));
		});
		socket.on('reindex:status', (data) => {
			window.__lastReindexStatus = data || {};
			window.dispatchEvent(new CustomEvent('reindex-status', { detail: data || {} }));
			if (data?.status === 'complete') {
				refreshCounts();
				loadTrashCount();
			}
		});
		const crudEvents = [
			'note:created', 'note:updated', 'note:deleted',
			'memory:created', 'memory:updated', 'memory:deleted',
			'url:created', 'url:updated', 'url:deleted',
			'email:created', 'email:updated', 'email:deleted',
			'counts:refresh',
		];
		for (const evt of crudEvents) {
			socket.on(evt, (data) => {
				window.dispatchEvent(new CustomEvent(evt, { detail: data || {} }));
				refreshCounts();
				loadTrashCount();
			});
		}
		for (const evt of ['obsidian:file-changed', 'obsidian:sync-requested']) {
			socket.on(evt, (data) => {
				window.dispatchEvent(new CustomEvent(evt, { detail: data || {} }));
				var connectionId = data?.connection_id;
				if (!connectionId) return;
				var item = document.querySelector(`[data-obsidian-connection-id="${String(connectionId).replace(/["\\]/g, '\\$&')}"]`);
				if (!item) return;
				var badges = item.querySelectorAll('.badge');
				var status = badges[1];
				if (!status) return;
				status.className = evt === 'obsidian:sync-requested' ? 'badge bg-warning text-dark' : data?.conflict ? 'badge bg-warning text-dark' : 'badge bg-info';
				status.textContent = evt === 'obsidian:sync-requested' ? 'Sync requested' : data?.conflict ? 'Sync conflict' : 'Last sync successful';
			});
		}
		socket.on('memory-health:changed', (data) => {
			window.dispatchEvent(new CustomEvent('memory-health:changed', { detail: data || {} }));
		});
		socket.on('email-counts:updated', (data) => {
			window.dispatchEvent(new CustomEvent('email-counts:updated', { detail: data || {} }));
		});
		window.addEventListener('email-counts:request', (event) => {
			socket.emit('email-counts:request', event.detail || {});
		});
		window.dispatchEvent(new CustomEvent('email-counts:socket-ready'));
	}

	// ── Same-tab CRUD: refresh counts immediately when items change via modals / batch ──
	for (const evt of ['item-modal-saved', 'item-modal-deleted', 'counts:refresh']) {
		window.addEventListener(evt, () => {
			refreshCounts();
			loadTrashCount();
		});
	}
	window.addEventListener('batch-done', () => {
		refreshCounts();
		loadTrashCount();
	});

	// ── Refresh counts when tab regains focus (catches events missed while backgrounded) ──
	document.addEventListener('visibilitychange', async () => {
		if (document.visibilityState === 'visible') {
			const refreshing = document.querySelector('meta[name="csrf-token"]').signupRefresh;
			if (refreshing) {
				try { await refreshing; } catch { return; }
			}
			refreshCounts();
			loadTrashCount();
		}
	});
});

// Both reads use the same rate limit. Keep at most one request and one trailing refresh per counter.
const [refreshCounts, loadTrashCount] = (() => {
	let retryAt = 0;
	function counter(path, apply) {
		let timer, running = false, dirty = false, retries = 0, errorShown = false;
		function schedule() {
			dirty = true;
			if (running) return;
			clearTimeout(timer);
			timer = setTimeout(read, Math.max(300, retryAt - Date.now()));
		}
		async function read() {
			// The batch-done event schedules both counters after the last page.
			if (document.getElementById('batch-delete-progress')?.classList.contains('d-none') === false) return;
			if (Date.now() < retryAt) return schedule();
			running = true;
			dirty = false;
			try {
				const result = await api('GET', path);
				if (!dirty) apply(result);
				errorShown = false;
				retries = 0;
			} catch (err) {
				if (err.code === 'signup_reauth') return;
				if (err.status === 429) {
					const delay = Number(err.retryAfter) * 1000 || Date.parse(err.retryAfter) - Date.now();
					retryAt = Math.max(retryAt, Date.now() + (delay > 0 ? delay : 1000 * 2 ** retries));
					if (retries < 2) {
						retries++;
						dirty = true;
						return;
					}
				}
				retries = 0;
				if (!dirty && path === '/counts' && !errorShown) {
					console.error('Failed to refresh counts:', err);
					showError('Unable to refresh project counts. Existing counts were kept.');
					errorShown = true;
				}
			} finally {
				running = false;
				if (dirty) schedule();
			}
		}
		return schedule;
	}

	const projects = counter('/counts', counts => {
		if (!counts || typeof counts !== 'object' || Array.isArray(counts)) throw new Error('Invalid project counts response');
		document.querySelectorAll('.project-item').forEach(el => {
			const pid = el.dataset.id;
			const pc = counts[pid] || { notes: 0, memory: 0, urls: 0, emails: 0 };
			const sectionCounts = el.querySelectorAll('.section-count');
			if (sectionCounts[0]) sectionCounts[0].textContent = pc.notes;
			if (sectionCounts[1]) sectionCounts[1].textContent = pc.memory;
			if (sectionCounts[2]) sectionCounts[2].textContent = pc.urls;
			if (sectionCounts[3]) sectionCounts[3].textContent = pc.emails;
		});
		// Also update overview cards if visible
		const overview = document.getElementById('project-overview');
		if (overview && currentProjectId) {
			const pc = counts[currentProjectId] || { notes: 0, memory: 0, urls: 0, emails: 0 };
			const cards = overview.querySelectorAll('.fw-bold');
			if (cards[0]) cards[0].textContent = pc.notes;
			if (cards[1]) cards[1].textContent = pc.memory;
			if (cards[2]) cards[2].textContent = pc.urls;
			if (cards[3]) cards[3].textContent = pc.emails;
		}
	});
	const trash = counter('/trash/count', ({ count }) => {
		const badge = document.getElementById('trash-count-badge');
		if (!badge || !Number.isSafeInteger(count) || count < 0) return;
		badge.textContent = count || '';
		badge.classList.toggle('d-none', !count);
	});
	return [projects, trash];
})();

// ---- Git Sync ----

async function addGitRepo(projectId) {
	const { value: formValues } = await Swal.fire({
		title: 'Add Git Repository',
		html: `
			<label class="swal-label" for="swal-git-name">Label</label>
			<input id="swal-git-name" class="swal2-input">
			<label class="swal-label" for="swal-git-url">Repository URL</label>
			<div class="input-group">
				<span class="input-group-text">https://</span>
				<input id="swal-git-url" class="form-control">
			</div>
			<label class="swal-label" for="swal-git-branch">Branch</label>
			<input id="swal-git-branch" class="swal2-input">
			<span class="swal-hint">Default: main</span>
			<label class="swal-label" for="swal-git-mode">Sync mode</label>
			<select id="swal-git-mode" class="swal2-select">
				<option value="read_only" selected>Read-only (import from git)</option>
				<option value="read_write">Read/write (also export back to git)</option>
			</select>
			<span class="swal-hint">Read-only never writes to your repo</span>
			<label class="swal-label" for="swal-git-token">Access token <small class="fw-normal text-muted">(private repos)</small></label>
			<input id="swal-git-token" class="swal2-input" type="password">
			<label class="swal-label" for="swal-git-notes">Notes directory</label>
			<input id="swal-git-notes" class="swal2-input">
			<span class="swal-hint">Default: notes</span>
			<label class="swal-label" for="swal-git-memories">Memories directory</label>
			<input id="swal-git-memories" class="swal2-input">
			<span class="swal-hint">Default: memories</span>
			<div class="swal2-checkbox-container mt-2" style="margin:0 1em">
				<label><input type="checkbox" id="swal-git-commit-sync" checked> Import commits as memories</label>
			</div>
			<label class="swal-label" for="swal-git-commit-days">Commit history days</label>
			<input id="swal-git-commit-days" class="swal2-input" type="number" min="1" value="90">
		`,
		focusConfirm: false,
		showCancelButton: true,
		confirmButtonText: 'Add',
		preConfirm: () => {
			let url = document.getElementById('swal-git-url').value.trim();
			if (!url) { Swal.showValidationMessage('Repository URL is required'); return false; }
			if (!url.startsWith('https://') && !url.startsWith('http://')) url = 'https://' + url;
			return {
				name: document.getElementById('swal-git-name').value.trim(),
				repo_url: url,
				branch: document.getElementById('swal-git-branch').value.trim() || 'main',
				sync_mode: document.getElementById('swal-git-mode').value,
				auth_token: document.getElementById('swal-git-token').value.trim(),
				notes_path: document.getElementById('swal-git-notes').value.trim() || 'notes',
				memories_path: document.getElementById('swal-git-memories').value.trim() || 'memories',
				commit_sync_enabled: document.getElementById('swal-git-commit-sync').checked,
				commit_history_days: parseInt(document.getElementById('swal-git-commit-days').value, 10) || 90,
			};
		},
	});
	if (!formValues) return;
	try {
		await api('POST', `/projects/${projectId}/git-repos`, formValues);
		loadProjectOverview(projectId);
		refreshProjectSettingsIfOpen('git');
		Swal.fire({ icon: 'success', title: 'Git repo added', timer: 1500, showConfirmButton: false });
	} catch (err) {
		Swal.fire('Error', err.message, 'error');
	}
}

async function editGitRepo(repoId) {
	try {
		const { repo } = await api('GET', `/git-repos/${repoId}`);
		const editUrl = (repo.repo_url || '').replace(/^https?:\/\//, '');
		const { value: formValues } = await Swal.fire({
			title: 'Edit Git Repository',
			html: `
				<label class="swal-label" for="swal-git-name">Label</label>
				<input id="swal-git-name" class="swal2-input" value="${repo.name || ''}">
				<label class="swal-label" for="swal-git-url">Repository URL</label>
				<div class="input-group">
					<span class="input-group-text">https://</span>
					<input id="swal-git-url" class="form-control" value="${editUrl}">
				</div>
				<label class="swal-label" for="swal-git-branch">Branch</label>
				<input id="swal-git-branch" class="swal2-input" value="${repo.branch || 'main'}">
				<span class="swal-hint">Default: main</span>
				<label class="swal-label" for="swal-git-mode">Sync mode</label>
				<select id="swal-git-mode" class="swal2-select">
					<option value="read_only" ${repo.sync_mode !== 'read_write' ? 'selected' : ''}>Read-only (import from git)</option>
					<option value="read_write" ${repo.sync_mode === 'read_write' ? 'selected' : ''}>Read/write (also export back to git)</option>
				</select>
				<span class="swal-hint">Read-only never writes to your repo</span>
				<label class="swal-label" for="swal-git-token">Access token <small class="fw-normal text-muted">(leave empty to keep)</small></label>
				<input id="swal-git-token" class="swal2-input" type="password">
				<label class="swal-label" for="swal-git-notes">Notes directory</label>
				<input id="swal-git-notes" class="swal2-input" value="${repo.notes_path || 'notes'}">
				<span class="swal-hint">Default: notes</span>
				<label class="swal-label" for="swal-git-memories">Memories directory</label>
				<input id="swal-git-memories" class="swal2-input" value="${repo.memories_path || 'memories'}">
				<span class="swal-hint">Default: memories</span>
				<div class="swal2-checkbox-container mt-2" style="margin:0 1em">
					<label><input type="checkbox" id="swal-git-commit-sync" ${repo.commit_sync_enabled !== false ? 'checked' : ''}> Import commits as memories</label>
				</div>
				<label class="swal-label" for="swal-git-commit-days">Commit history days</label>
				<input id="swal-git-commit-days" class="swal2-input" type="number" min="1" value="${repo.commit_history_days || 90}">
				<div class="swal2-checkbox-container mt-2" style="margin:0 1em">
					<label><input type="checkbox" id="swal-git-enabled" ${repo.enabled ? 'checked' : ''}> Enabled</label>
				</div>
			`,
			focusConfirm: false,
			showCancelButton: true,
			confirmButtonText: 'Save',
			preConfirm: () => {
				let rawUrl = document.getElementById('swal-git-url').value.trim();
				if (rawUrl && !rawUrl.startsWith('https://') && !rawUrl.startsWith('http://')) rawUrl = 'https://' + rawUrl;
				const data = {
					name: document.getElementById('swal-git-name').value.trim(),
					repo_url: rawUrl,
					branch: document.getElementById('swal-git-branch').value.trim(),
					notes_path: document.getElementById('swal-git-notes').value.trim(),
					memories_path: document.getElementById('swal-git-memories').value.trim(),
					commit_sync_enabled: document.getElementById('swal-git-commit-sync').checked,
					commit_history_days: parseInt(document.getElementById('swal-git-commit-days').value, 10) || 90,
					enabled: document.getElementById('swal-git-enabled').checked,
					sync_mode: document.getElementById('swal-git-mode').value,
				};
				const tok = document.getElementById('swal-git-token').value.trim();
				if (tok) data.auth_token = tok;
				return data;
			},
		});
		if (!formValues) return;
		await api('PUT', `/git-repos/${repoId}`, formValues);
		const activeProject = document.querySelector('.project-item.active')?.dataset?.id;
		if (activeProject) loadProjectOverview(activeProject);
		refreshProjectSettingsIfOpen('git');
		Swal.fire({ icon: 'success', title: 'Updated', timer: 1500, showConfirmButton: false });
	} catch (err) {
		Swal.fire('Error', err.message, 'error');
	}
}

async function deleteGitRepo(repoId) {
	const result = await Swal.fire({
		title: 'Remove git repo?',
		text: 'This removes the sync configuration. Synced items remain.',
		icon: 'warning',
		showCancelButton: true,
		confirmButtonColor: '#d33',
		confirmButtonText: 'Remove',
	});
	if (!result.isConfirmed) return;
	try {
		await api('DELETE', `/git-repos/${repoId}`);
		const activeProject = document.querySelector('.project-item.active')?.dataset?.id;
		if (activeProject) loadProjectOverview(activeProject);
		refreshProjectSettingsIfOpen('git');
	} catch (err) {
		Swal.fire('Error', err.message, 'error');
	}
}

function escapeHtml(value) {
	return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#39;',
	}[ch]));
}

function gitSyncSummaryText(summary = {}) {
	return `${summary.imported_files || 0} imported, ${summary.exported_files || 0} exported, ${summary.imported_commits || 0} commits, ${summary.conflicts || 0} conflicts`;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForGitSync(repoId) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < 10 * 60 * 1000) {
		const status = await api('GET', `/git-repos/${repoId}/status`);
		if (status.status !== 'in_progress') return status;
		await sleep(2000);
	}
	throw new Error('Sync is still running. Check the sync log for progress.');
}

async function triggerGitSync(repoId) {
	try {
		Swal.fire({ title: 'Syncing…', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
		await api('POST', `/git-repos/${repoId}/sync`, { background: true });
		const result = await waitForGitSync(repoId);
		const activeProject = document.querySelector('.project-item.active')?.dataset?.id;
		if (activeProject) loadProjectOverview(activeProject);
		refreshProjectSettingsIfOpen('git');
		const summary = result.summary || {};
		if (result.status === 'failed') {
			Swal.fire('Sync failed', result.error || summary.message || 'Sync failed', 'error');
			return;
		}
		const detail = gitSyncSummaryText(summary);
		Swal.fire({ icon: 'success', title: 'Sync complete', text: detail, timer: 2500, showConfirmButton: false });
	} catch (err) {
		Swal.fire('Sync failed', err.message, 'error');
	}
}

async function showGitSyncLogs(repoId) {
	try {
		const { logs } = await api('GET', `/git-repos/${repoId}/logs?limit=200`);
		const rows = logs.map((log) => {
			const date = window.StreamientDateFormat?.formatLocale(log.createdAt, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) || '';
			const details = log.details && Object.keys(log.details).length
				? `<div class="text-muted small">${escapeHtml(JSON.stringify(log.details))}</div>`
				: '';
			const badgeClass = {
				success: 'bg-success',
				warning: 'bg-warning text-dark',
				error: 'bg-danger',
				info: 'bg-secondary',
			}[log.level] || 'bg-secondary';
			return `
				<div class="border-bottom py-2 text-start">
					<div class="d-flex justify-content-between gap-3">
						<span><span class="badge ${badgeClass} me-2">${escapeHtml(log.level)}</span>${escapeHtml(log.message)}</span>
						<span class="text-muted small text-nowrap">${escapeHtml(date)}</span>
					</div>
					${details}
				</div>
			`;
		}).join('');
		await Swal.fire({
			title: 'Git Sync Log',
			html: `<div style="max-height:60vh;overflow:auto">${rows || '<p class="text-muted text-start mb-0">No sync logs in the last 14 days.</p>'}</div>`,
			width: 900,
			confirmButtonText: 'Close',
		});
	} catch (err) {
		Swal.fire('Error', err.message, 'error');
	}
}

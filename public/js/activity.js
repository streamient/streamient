(function () {
	let dispose;

	function mount(root, projectId) {
		const get = (name) => root.querySelector(`[data-pa-${name}]`);
		const feed = get('feed');
		const status = get('status');
		const more = get('more');
		const retry = get('retry');
		const locked = get('locked');
		const error = get('error');
		const lifetime = new AbortController();
		const { signal } = lifetime;
		let loading = false;
		let cursor;
		const seen = new Set();
		const pendingChanges = [];

		const project = document.querySelector(`#project-list [data-id="${CSS.escape(projectId)}"]`);
		if (project) {
			get('project').textContent = project.querySelector('.project-item-name').textContent;
			get('color').style.backgroundColor = project.querySelector('.project-color').style.backgroundColor;
			get('project-label').hidden = false;
		}

		function clear() {
			feed.replaceChildren();
			seen.clear();
			cursor = undefined;
			more.hidden = true;
		}

		function invalidateSource(container, type, id, at, deleted) {
			for (const button of container.querySelectorAll('[data-pa-source]')) {
				if (button.dataset.paSourceType !== type || button.dataset.paSource !== id) continue;
				const revision = Date.parse(button.dataset.sourceAt);
				if (at < revision || (at === revision && !deleted)) continue;
				const row = button.closest('.st-pa-reference');
				if (row.contains(document.activeElement)) row.closest('.st-pa-event').querySelector('.st-pa-heading').focus({ preventScroll: true });
				row.remove();
			}
		}

		function sourceChanged({ type, detail }) {
			const source = type.startsWith('note:') ? 'notes' : type.startsWith('memory:') ? 'memory' : detail.type;
			const id = detail._id || detail.id;
			if (!id || !['notes', 'memory'].includes(source)) return;
			const change = [source, id, Date.parse(detail.updatedAt), type.endsWith('deleted')];
			invalidateSource(feed, ...change);
			// A page already in flight can still contain the old excerpt.
			if (loading) pendingChanges.push(change);
		}
		for (const name of ['item-modal-saved', 'item-modal-deleted', 'note:updated', 'note:deleted', 'memory:updated', 'memory:deleted']) {
			window.addEventListener(name, sourceChanged, { signal });
		}

		function append(html) {
			const template = document.createElement('template');
			template.innerHTML = html;
			for (const change of pendingChanges) invalidateSource(template.content, ...change);
			StreamientDateFormat.refresh(template.content);
			let first;
			for (const group of [...template.content.children]) {
				const items = group.querySelector('[data-pa-events]');
				for (const row of [...items.children]) {
					if (seen.has(row.dataset.paEvent)) row.remove();
					else seen.add(row.dataset.paEvent);
				}
				if (!items.firstElementChild) continue;
				first ||= items.firstElementChild.querySelector('button');
				const last = feed.lastElementChild;
				if (last?.dataset.paDay === group.dataset.paDay) last.querySelector('[data-pa-events]').append(...items.children);
				else feed.append(group);
			}
			return first;
		}

		async function load() {
			if (loading || signal.aborted) return;
			loading = true;
			error.hidden = true;
			more.setAttribute('aria-disabled', 'true');
			more.textContent = 'Loading older activity…';
			if (!cursor) status.textContent = 'Loading activity…';
			const query = new URLSearchParams({ project_id: projectId });
			if (cursor) query.set('cursor', cursor);
			const current = () => !signal.aborted && root.isConnected && window.currentProjectId === projectId;
			try {
				const response = await fetch('/ajax/activity?' + query, demoFetchOptions({ signal, cache: 'no-store' }));
				if (!current()) return;
				if (handleDemoExpiredResponse(response)) return;
				if (response.status === 401 || isLoginRedirect(response)) return redirectToLogin();
				const data = await response.json().catch(() => null);
				if (!current()) return;

				if (response.status === 403 && data?.code === 'pro_required') {
					clear();
					locked.hidden = false;
					return;
				}
				if (response.status === 403 || response.status === 404) clear();
				if (!response.ok || data?.project_id !== projectId || typeof data.html !== 'string') throw new Error('Activity unavailable');
				const first = append(data.html);
				cursor = data.next_cursor;
				if (!cursor && document.activeElement === more && first) first.focus({ preventScroll: true });
				more.hidden = !cursor;
				if (!seen.size) status.textContent = 'No activity yet.';
			} catch (err) {
				if (!current()) return;
				get('error-message').textContent = cursor ? 'Could not load older activity.' : 'Could not load activity for this project.';
				error.hidden = false;
			} finally {
				pendingChanges.length = 0;
				if (current()) {
					loading = false;
					more.removeAttribute('aria-disabled');
					more.textContent = 'Load older activity';
					if (status.textContent === 'Loading activity…') status.textContent = '';
				}
			}
		}

		root.addEventListener('click', (event) => {
			const button = event.target.closest('button');
			if (!button) return;
			if (button === more || button === retry) return void load();
			if (button.hasAttribute('data-pa-source')) return void window.openItemModal(button.dataset.paSourceType, button.dataset.paSource, { evidence: { projectId, at: button.dataset.sourceAt } });
			if (!button.matches('.st-pa-toggle')) return;
			const panel = document.getElementById(button.getAttribute('aria-controls'));
			const expanded = panel.hidden;
			panel.hidden = !expanded;
			button.setAttribute('aria-expanded', String(expanded));
			const preview = button.parentElement.querySelector('[data-pa-preview]');
			if (preview) preview.hidden = expanded;
		}, { signal });

		void load();
		return () => {
			lifetime.abort();
			clear();
			locked.hidden = true;
			error.hidden = true;
		};
	}

	const section = {
		mount() {
			const root = document.querySelector('[data-project-activity]');
			if (!root) return;
			if (!window.currentProjectId) {
				root.querySelector('[data-pa-status]').textContent = 'Select a project to view activity.';
				return;
			}
			dispose = mount(root, window.currentProjectId);
		},
		unmount() {
			dispose?.();
			dispose = undefined;
		},
	};
	window.__sections.activity = section;
	window.addEventListener('search-project-changed', section.unmount);
	window.addEventListener('pagehide', (event) => {
		if (event.persisted) section.unmount();
	});
	window.addEventListener('pageshow', (event) => {
		if (event.persisted) section.mount();
	});
})();

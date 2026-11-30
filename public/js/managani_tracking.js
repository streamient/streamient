(function () {
	const pages = JSON.parse(document.currentScript.dataset.pageContext);
	const workspaceId = document.currentScript.dataset.workspaceId;
	const content = document.getElementById('page-content');
	const ignored = '[data-managani-ignore], [contenteditable], .fw-root, #feedback-widget-root, .fw-survey-card';
	const interactiveControl = 'a[href], button, [role="button"], [role="tab"], [role="menuitem"], input[type="button"], input[type="submit"], input[type="reset"]';
	let currentPage = window.location.pathname.replace(/\/$/, '');
	window.Managani ||= {};
	window.Managani._queue ||= [];

	const maxPendingEvents = 50;
	let widgetFailed = false;
	function stopBuffering() {
		widgetFailed = true;
		const queue = window.Managani._queue;
		if (queue) window.Managani._queue = queue.filter(entry => entry.source !== 'streamient');
	}
	window.setTimeout(() => {
		if (!widgetFailed && typeof window.Managani.track !== 'function') stopBuffering();
	}, 30_000);
	document.addEventListener('error', (event) => {
		if (event.target.id === 'streamient-managani-widget') stopBuffering();
	}, true);

	function track(event, context, details = {}) {
		const metadata = { page: Object.hasOwn(pages, currentPage) ? currentPage : '', ...context, surface: 'in_app', app_instance: 'streamient', ...(workspaceId ? { workspace_id: workspaceId } : {}), ...details };
		const widget = window.Managani;
		if (typeof widget.track === 'function') {
			void Promise.resolve(widget.track(event, metadata)).catch(() => {});
		} else if (!widgetFailed && widget._queue.length < maxPendingEvents) {
			widget._queue.push({ source: 'streamient', method: 'track', args: [event, metadata] });
		}
	}

	function setPageContext(element, context) {
		if (!element || !context) return;
		element.dataset.managaniFeature = context.feature;
		element.dataset.managaniSection = context.section;
	}

	function elementContext(element) {
		return {
			feature: element.closest('[data-managani-feature]')?.dataset.managaniFeature || pages[currentPage]?.feature || 'workspace',
			section: element.closest('[data-managani-section]')?.dataset.managaniSection || pages[currentPage]?.section || 'navigation',
		};
	}

	function dialogOpened(element) {
		if (!element?.hasAttribute('data-managani-dialog') || element.closest(ignored)) return;
		track('ui_dialog_open', elementContext(element), { diagnostic: true });
	}

	setPageContext(content, pages[currentPage === '/news' ? '/dashboard' : currentPage]);
	window.streamientTracking = {
		pageview(path) {
			if (!Object.hasOwn(pages, path)) return;
			currentPage = path;
			if (path !== '/news') setPageContext(content, pages[path]);
			track('pageview', pages[path]);
		},
		settingsView(path, element) {
			const settingsPath = path === '/settings' ? '/settings/profile' : path;
			if (!Object.hasOwn(pages, settingsPath)) return;
			setPageContext(element, pages[settingsPath]);
			dialogOpened(element);
		},
		dialogOpened,
	};

	document.addEventListener('click', (event) => {
		if (event.target.closest?.(ignored)) return;
		const control = event.target.closest?.(interactiveControl);
		if (!control) return;
		const label = control.dataset.managaniLabel || (control.tagName === 'A' ? 'Link' : 'Control');
		track('ui_click', elementContext(control), { element_text: label, diagnostic: true });
	}, true);
	function trackField(event) {
		const field = event.target;
		if (!field.matches?.('input, select, textarea') || field.closest(ignored)) return;
		if (['hidden', 'password', 'file', 'button', 'submit', 'reset', 'image'].includes(field.type)) return;
		const fieldKey = ['id', 'name', 'autocomplete', 'aria-label', 'placeholder'].map(key => field.getAttribute(key) || '').join(' ');
		if (/password|passphrase|passcode|token|secret|api[-_ ]?key|bearer|auth|credit|card|cc-|cvc|cvv|ssn|social[-_ ]?security|one[-_ ]?time/i.test(fieldKey)) return;
		track(event.type === 'focusin' ? 'ui_input_focus' : 'ui_input_change', elementContext(field), { diagnostic: true });
	}
	document.addEventListener('focusin', trackField, true);
	document.addEventListener('change', trackField, true);
	document.addEventListener('submit', (event) => {
		const form = event.target;
		if (form.tagName !== 'FORM' || form.closest(ignored)) return;
		track('ui_submit', elementContext(form), { element_text: form.dataset.managaniLabel || 'Form', diagnostic: true });
	}, true);
	document.addEventListener('shown.bs.modal', (event) => dialogOpened(event.target));
})();

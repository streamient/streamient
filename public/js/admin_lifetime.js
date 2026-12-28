document.addEventListener('DOMContentLoaded', () => {
	const controls = document.getElementById('lifetime-admin-controls');
	const status = document.getElementById('lifetime-admin-status');
	const retry = document.getElementById('lifetime-load');
	const offerForm = document.getElementById('lifetime-offer');
	const offerSave = offerForm.querySelector('[type="submit"]');
	const enable = document.getElementById('lifetime-enable');
	const stop = document.getElementById('lifetime-stop');
	const releaseForm = document.getElementById('lifetime-release');
	const addPartner = document.getElementById('lifetime-new-partner');
	const partners = document.getElementById('lifetime-partners');
	const rowTemplate = document.getElementById('lifetime-partner-row');
	const dialog = document.getElementById('lifetime-partner-modal');
	const partnerForm = document.getElementById('lifetime-partner-form');
	const partnerSave = partnerForm.querySelector('[type="submit"]');
	const partnerError = document.getElementById('lifetime-partner-error');
	const limitNames = ['team_projects', 'pro_ai_daily', 'team_ai_daily'];
	const codes = new Map();
	const rows = new Map();
	let currentOffer, defaults;
	let editing;
	let dialogTrigger;

	async function request(path = '', method = 'GET', body) {
		const headers = { Accept: 'application/json' };
		if (body) headers['Content-Type'] = 'application/json';
		const response = await fetch('/admin/api/lifetime' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || 'Lifetime request failed. Check the current status before trying again.');
		return data;
	}

	function updateOffer(offer) {
		currentOffer = offer;
		const offerEnabled = offer.enabled === true && limitNames.every(name => Number.isSafeInteger(offer[name]) && offer[name] > 0);
		document.getElementById('lifetime-sales-status').textContent = offerEnabled ? 'New sales are enabled.' : 'New sales are off.';
		offerSave.textContent = offerEnabled ? 'Save offer limits' : 'Save limits with sales off';
		enable.hidden = offerEnabled;
		stop.hidden = !offerEnabled;
		document.getElementById('lifetime-defaults').hidden = limitNames.every(name => Object.hasOwn(offer, name));
		for (const name of limitNames) offerForm.elements[name].value = Object.hasOwn(offer, name) ? offer[name] : defaults[name];
	}

	function updateCounts(data) {
		document.getElementById('lifetime-counts').textContent = data.reserved + ' reserved · ' + data.sold + ' sold · ' + data.cap + ' places in this region';
	}

	function updatePartner(item) {
		let row = rows.get(item.code);
		codes.set(item.code, item);
		if (!row) {
			row = rowTemplate.content.firstElementChild.cloneNode(true);
			rows.set(item.code, row);
			partners.append(row);
			const edit = row.querySelector('button');
			edit.setAttribute('aria-label', 'Edit partner code ' + item.code);
			edit.addEventListener('click', () => openPartner(edit, codes.get(item.code)));
		}
		const display = {
			...item,
			expires_at: item.expires_at.replace('T', ' ').replace('Z', ''),
			usage: item.used + ' / ' + item.cap,
			status: !item.enabled ? 'Disabled' : Date.parse(item.expires_at) <= Date.now() ? 'Expired' : 'Enabled',
		};
		for (const cell of row.querySelectorAll('[data-partner-field]')) cell.textContent = display[cell.dataset.partnerField];
		document.getElementById('lifetime-no-partners').hidden = true;
	}

	async function load() {
		retry.disabled = true;
		try {
			const data = await request();
			defaults = data.defaults;
			updateOffer(data.offer);
			updateCounts(data);
			data.codes.forEach(updatePartner);
			controls.hidden = false;
			retry.hidden = true;
			status.textContent = '';
		} catch (error) {
			status.textContent = error.message;
			retry.hidden = false;
		} finally {
			retry.disabled = false;
		}
	}

	async function confirm(title, text, confirmButtonText) {
		return (await window.Swal.fire({ icon: 'warning', title, text, confirmButtonText, showCancelButton: true, reverseButtons: true })).isConfirmed;
	}

	async function run(button, operation) {
		if (button.disabled) return;
		button.disabled = true;
		try {
			status.textContent = '';
			await operation();
		} catch (error) {
			await window.Swal.fire({ icon: 'error', title: 'Lifetime request failed', text: error.message });
		} finally {
			button.disabled = false;
		}
	}

	function openPartner(trigger, item) {
		editing = item;
		dialogTrigger = trigger;
		partnerForm.reset();
		partnerSave.disabled = true;
		partnerError.hidden = true;
		partnerForm.elements.code.readOnly = Boolean(item);
		partnerForm.elements.partner.readOnly = Boolean(item);
		document.getElementById('lifetime-partner-title').textContent = item ? 'Edit partner code' : 'Create partner code';
		if (item) {
			for (const name of ['code', 'partner', 'cap', 'discount_bps', 'commission_bps']) partnerForm.elements[name].value = item[name];
			partnerForm.elements.expires_at.value = item.expires_at.slice(0, -1);
			partnerForm.elements.enabled.checked = item.enabled;
		}
		window.BsModal.getOrCreateInstance(dialog).show();
	}

	retry.addEventListener('click', load);
	offerForm.addEventListener('submit', event => {
		event.preventDefault();
		if (stop.disabled || offerSave.disabled || enable.disabled) return;
		const opening = event.submitter === enable;
		run(opening ? enable : offerSave, async () => {
			if (opening && !await confirm('Enable new lifetime sales?', 'Confirm the shared regional ledger and Stripe test checks are complete.', 'Enable sales')) return;
			const limits = Object.fromEntries(limitNames.map(name => [name, offerForm.elements[name].valueAsNumber]));
			const { offer } = await request('/offer', 'PUT', { ...limits, expected_offer: currentOffer, ...(opening && { enabled: true, confirm_enable: true }) });
			updateOffer(offer);
			status.textContent = offer.enabled ? 'Offer saved. Sales are enabled.' : 'Offer saved. Sales are off.';
		});
	});
	stop.addEventListener('click', () => run(stop, async () => {
		if (offerSave.disabled || enable.disabled) return;
		const { offer } = await request('/offer', 'PUT', { enabled: false });
		updateOffer(offer);
		status.textContent = 'New sales stopped.';
		offerSave.focus();
	}));

	addPartner.addEventListener('click', () => openPartner(addPartner));
	dialog.addEventListener('hide.bs.modal', event => { if (partnerSave.disabled) event.preventDefault(); });
	dialog.addEventListener('shown.bs.modal', () => {
		partnerSave.disabled = false;
		(editing ? partnerForm.elements.expires_at : partnerForm.elements.code).focus();
	});
	dialog.addEventListener('hidden.bs.modal', () => dialogTrigger?.focus());
	partnerForm.addEventListener('submit', async event => {
		event.preventDefault();
		if (partnerSave.disabled) return;
		const fields = partnerForm.elements;
		const code = fields.code.value.trim().toUpperCase();
		partnerSave.disabled = true;
		try {
			partnerError.hidden = true;
			if (!editing && codes.has(code)) throw new Error('This code already exists. Edit the existing code to update it.');
			const { partner } = await request('/partner', 'PUT', {
				code, partner: fields.partner.value.trim(), expires_at: new Date(fields.expires_at.value + 'Z').toISOString(),
				cap: fields.cap.valueAsNumber, discount_bps: fields.discount_bps.valueAsNumber,
				commission_bps: fields.commission_bps.valueAsNumber, enabled: fields.enabled.checked,
			});
			updatePartner({ ...partner, used: codes.get(partner.code)?.used ?? 0 });
			partnerSave.disabled = false;
			window.BsModal.getInstance(dialog).hide();
			status.textContent = 'Partner code saved.';
		} catch (error) {
			partnerError.textContent = error.message;
			partnerError.hidden = false;
		} finally {
			partnerSave.disabled = false;
		}
	});

	releaseForm.addEventListener('submit', event => {
		event.preventDefault();
		run(releaseForm.querySelector('[type="submit"]'), async () => {
			const input = releaseForm.elements.order_id;
			const id = input.value.trim();
			if (!await confirm('Verify expired hold?', 'Check order ' + id + ' in this region and release it only if Stripe verifies no payment.', 'Verify and release')) return;
			const result = await request('/release', 'POST', { id });
			if (!result.released) throw new Error('The hold was not confirmed released. Check the sales CSV.');
			if (input.value.trim() === id) input.value = '';
			status.textContent = 'Expired hold released.';
			try {
				const data = await request();
				updateCounts(data);
				for (const item of data.codes) if (codes.has(item.code)) updatePartner(item);
			} catch {
				status.textContent += ' Reopen this page to refresh counts.';
			}
		});
	});

	load();
});

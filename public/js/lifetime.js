(() => {
	const root = document.currentScript.closest('[data-lifetime]');
	const panel = root.closest('.subscription-panel') || root.parentElement;
	const intent = new URLSearchParams(location.search);
	const selectedPlan = intent.get('interval') === 'lifetime' && intent.get('plan');
	const returned = intent.get('lifetime') === 'return';
	const canUpgrade = root.dataset.canUpgrade === 'true';
	const status = root.querySelector('[data-lifetime-status]');
	const alert = root.querySelector('[data-lifetime-error]');
	const refresh = root.querySelector('[data-lifetime-refresh]');
	const resume = root.querySelector('[data-lifetime-resume]');
	const retry = root.querySelector('[data-lifetime-retry]');
	const form = root.querySelector('[data-lifetime-code]');
	const codeInput = form.elements.code;
	const quotes = root.querySelector('[data-lifetime-quotes]');
	const orderLimits = root.querySelector('[data-lifetime-order]');
	const recurringActions = panel.querySelectorAll('[data-recurring-action]');
	const states = {
		pending: returned ? 'Payment confirmation is delayed. Access changes after Streamient verifies payment.' : 'Checkout is pending. Closing Checkout keeps your place reserved until expiry is verified.',
		active: 'Payment confirmed. Lifetime access is active.',
		disputed: 'Payment is disputed. Lifetime access is paused while the dispute is open.',
		refunded: 'Payment was fully refunded. Lifetime access has ended.',
		lost: 'The dispute was lost. Lifetime access has ended.',
		reversed: 'Payment was reversed. Lifetime access has ended.',
		released: 'The reservation was released. Lifetime access is inactive.',
	};
	let busy = false;
	let hadOrder = root.dataset.locked === 'true';
	let order;
	let appliedCode = selectedPlan ? intent.get('code') || '' : '';
	let hasQuotes = false;
	codeInput.value = appliedCode;

	function showError(message) {
		alert.textContent = message;
		alert.hidden = !message;
	}

	async function request(path, body) {
		const headers = { Accept: 'application/json' };
		const options = { headers, signal: AbortSignal.timeout(15000), cache: 'no-store', redirect: 'error' };
		if (body) {
			headers['Content-Type'] = 'application/json';
			Object.assign(options, { method: 'POST', body: JSON.stringify(body) });
		}
		const response = await fetch('/billing/lifetime' + path, options);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw Object.assign(new Error(data.error || 'Could not check lifetime billing. Try again.'), { code: data.code });
		return data;
	}

	function showLimits(container, limits) {
		for (const field of container.querySelectorAll('[data-limit]')) {
			const value = limits?.[field.dataset.limit];
			field.textContent = Number.isSafeInteger(value) && value > 0 ? value.toLocaleString() : 'Unavailable';
		}
	}

	function showQuotes() {
		quotes.hidden = !hasQuotes || codeInput.value.trim().toUpperCase() !== appliedCode;
	}

	async function load(control, code = appliedCode) {
		if (busy) return;
		busy = true;
		control.disabled = true;
		showError('');
		try {
			appliedCode = code.trim().toUpperCase();
			let codeError;
			const data = await request(appliedCode ? '?' + new URLSearchParams({ code: appliedCode }) : '').catch(error => {
				if (!appliedCode || error.code !== 'lifetime_unavailable') throw error;
				codeError = error;
				return request('');
			});
			order = data.order;
			hadOrder ||= Boolean(order);
			panel.querySelector('[data-current-subscription]').hidden = hadOrder;
			for (const action of recurringActions) action.hidden = hadOrder;
			orderLimits.hidden = !order;
			resume.hidden = order?.state !== 'pending' || order.can_resume !== true;
			retry.hidden = order?.state !== 'pending' || order.can_retry !== true;
			form.hidden = !data.enabled || !canUpgrade || hadOrder;
			root.hidden = !order && !hadOrder && form.hidden && !selectedPlan && !returned;
			hasQuotes = false;
			showQuotes();
			if (order) {
				showLimits(orderLimits, order.limits);
				const plan = order.plan === 'pro' ? 'Pro' : order.plan === 'team' ? 'Team' : '';
				const terms = [plan && plan + ' lifetime', order.code && 'Partner code ' + order.code].filter(Boolean).join(' · ');
				status.textContent = (terms ? terms + '. ' : '') + (states[order.state] || 'Payment status is unavailable. Refresh to check again.');
			} else if (hadOrder) {
				status.textContent = 'The previous lifetime order is no longer shown. Reopen Subscription to check your current plan.';
			} else if (form.hidden) {
				status.textContent = returned ? 'No current lifetime order was found. Refresh to check your payment status.' : 'Lifetime offers are currently unavailable.';
			} else {
				status.textContent = returned ? 'No current lifetime order was found. Refresh to check your payment status.' : selectedPlan ? 'Review the current price and limits before continuing to checkout.' : '';
				if (codeError) {
					showError(codeError.message);
					return;
				}
				const offers = data.quotes || [];
				for (const card of quotes.querySelectorAll('[data-quote]')) {
					const quote = offers.find(item => item.plan === card.dataset.quote && ['usd', 'eur'].includes(item.currency));
					card.hidden = !quote;
					if (!quote) continue;
					const currency = quote.currency.toUpperCase();
					const money = cents => new Intl.NumberFormat('en', { style: 'currency', currency }).format(cents / 100);
					card.querySelector('[data-price]').textContent = money(quote.subtotal) + ' ' + currency + ' before tax';
					const discount = card.querySelector('[data-discount]');
					discount.hidden = !quote.code;
					discount.textContent = quote.code ? quote.code + ' · ' + (quote.discount_bps / 100) + '% off ' + money(quote.list) : '';
					showLimits(card, quote.limits);
					const buy = card.querySelector('[data-buy]');
					if (buy) {
						buy.onclick = () => checkout(buy, quote.plan, quote.code, quote);
						const secondary = Boolean(selectedPlan) && selectedPlan !== quote.plan;
						buy.classList.toggle('btn-primary', !secondary);
						buy.classList.toggle('btn-outline-primary', secondary);
					}
				}
				hasQuotes = offers.length > 0;
				showQuotes();
				if (!hasQuotes) status.textContent = 'Lifetime offers are currently unavailable. Refresh to check your status.';
			}
		} catch (error) {
			if (hadOrder || selectedPlan || returned) root.hidden = false;
			hasQuotes = false;
			showQuotes();
			resume.hidden = retry.hidden = true;
			status.textContent = 'Lifetime status could not be updated.';
			showError(error.message);
		} finally {
			control.disabled = false;
			busy = false;
		}
	}

	async function checkout(button, plan, code, quote) {
		if (busy) return;
		busy = true;
		button.disabled = true;
		for (const action of recurringActions) action.hidden = true;
		showError('');
		try {
			const result = await request('/checkout', { plan, ...(code && { code }), quote });
			const url = new URL(result.url);
			if (url.protocol !== 'https:') throw new Error('Checkout link unavailable.');
			if (root.isConnected && !panel.inert) location.assign(url);
		} catch (error) {
			if (button === resume || button === retry) {
				button.hidden = true;
				showError(error.message + ' Refresh your lifetime status.');
			} else if (error.code === 'lifetime_quote_changed') {
				busy = false;
				await load(refresh);
				if (hasQuotes) showError(error.message);
			} else showError(error.message + ' Refresh your status or retry the same selection if checkout did not open.');
		} finally {
			button.disabled = false;
			busy = false;
		}
	}

	form.addEventListener('submit', event => {
		event.preventDefault();
		load(event.submitter || form.querySelector('button'), codeInput.value);
	});
	codeInput.addEventListener('input', showQuotes);
	refresh.addEventListener('click', () => load(refresh));
	for (const button of [resume, retry]) button.addEventListener('click', () => checkout(button, order.plan, order.code));
	load(refresh);
})();

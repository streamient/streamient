import { parseConversations, sensitive } from './conversation_parser.js';

const endpoint = '/notes/conversation-import';
const date = time => time ? new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Unknown date';
const speaker = turn => [sensitive(turn.name) ? null : turn.name, turn.speaker, date(turn.time)].filter(Boolean).join(' · ');

export async function openImport(updater, trigger) {
	const Modal = await ensureBootstrapModal();
	if (!trigger.isConnected || document.querySelector('.conversation-import')) return;
	const dialog = document.getElementById('conversation-dialog').content.firstElementChild.cloneNode(true);
	document.body.append(dialog);
	const modal = new Modal(dialog);
	const get = id => dialog.querySelector('#ci-' + id);
	const clone = id => get(id).content.firstElementChild.cloneNode(true);
	const project = get('project'), files = get('files'), next = get('next'), back = get('back'), status = get('status');
	let import_id, lastAttempt;
	let chats = [], chat, drafts = [], step, busy = false;
	project.value = currentProjectId || '';
	files.disabled = !project.value;
	project.onchange = () => { files.disabled = !project.value; };
	dialog.addEventListener('hide.bs.modal', event => { if (busy) event.preventDefault(); });
	dialog.addEventListener('hidden.bs.modal', () => {
		modal.dispose();
		dialog.remove();
		trigger.closest('.dropdown')?.querySelector('.dropdown-toggle').focus();
	});

	function show(page) {
		step = page;
		for (const id of ['choose', 'select', 'review', 'receipt']) get(id).hidden = id !== step;
		project.disabled = step !== 'choose' || !!chats.length;
		back.textContent = { choose: 'Cancel', select: 'Conversations', review: 'Back', receipt: 'Done' }[step];
		status.textContent = '';
		dialog.querySelector('.modal-body').scrollTop = 0;
		update();
	}

	function update() {
		next.hidden = step === 'choose' || (step === 'receipt' && !drafts.some(d => d.result.status === 'failed'));
		next.textContent = step === 'select' ? 'Review excerpts (' + drafts.length + ')' : step === 'review' ? 'Save source notes' : 'Retry failed';
		next.disabled = busy || !drafts.length || (step === 'review' && drafts.some(d => !d.text.trim() || d.text.length > 8000 || sensitive(d.text)));
	}

	function list() {
		const query = get('search').value.trim().toLowerCase();
		const matches = chats.filter(c => !query || c.title?.toLowerCase().includes(query) || c.messages.some(m => m.text.toLowerCase().includes(query)));
		const rows = get('chats');
		rows.replaceChildren();
		function more() {
			for (const item of matches.slice(rows.childElementCount, rows.childElementCount + 100)) {
				const row = clone('chat');
				row.firstElementChild.textContent = item.title || 'Untitled conversation';
				row.disabled = !item.messages.length;
				const count = item.ambiguous ? 'Unclear branch · skipped' : item.messages.length + ' visible messages';
				row.lastElementChild.textContent = [item.provider, date(item.time), count].join(' · ');
				row.onclick = () => select(item);
				rows.append(row);
			}
			get('more-chats').hidden = rows.childElementCount >= matches.length;
			status.textContent = rows.childElementCount + ' of ' + matches.length + ' conversations';
		}
		get('more-chats').onclick = more;
		more();
	}

	get('search').oninput = list;
	files.onchange = async () => {
		chats = [];
		get('list').hidden = true;
		get('search').value = '';
		if (!files.files.length) { project.disabled = false; return; }
		files.disabled = project.disabled = true;
		status.textContent = 'Reading files on this device…';
		try {
			chats = await parseConversations(Array.from(files.files));
			get('list').hidden = false;
			list();
		} catch (error) {
			files.value = '';
			project.disabled = false;
			status.textContent = error.message;
		} finally {
			files.disabled = false;
		}
	};

	function select(item) {
		chat = item;
		lastAttempt = null;
		show('select');
		get('title').textContent = chat.title || 'Untitled conversation';
		get('branch').textContent = [chat.provider, date(chat.time), chat.messages.length + ' visible messages', chat.omitted ? chat.omitted + ' omitted from the selected path' : ''].filter(Boolean).join(' · ');
		const turns = get('turns');
		turns.replaceChildren();
		function more() {
			for (const turn of chat.messages.slice(turns.childElementCount, turns.childElementCount + 25)) {
				const row = clone('turn'), field = row.querySelector('textarea');
				row.querySelector('span').textContent = speaker(turn);
				field.value = turn.text;
				field.setAttribute('aria-label', speaker(turn));
				row.lastElementChild.hidden = !sensitive(turn.text) && !sensitive(turn.name || '');
				row.querySelector('button').onclick = () => {
					const start = field.selectionStart, end = field.selectionEnd;
					const offset = start === end ? 0 : start;
					const text = start === end ? field.value : field.value.slice(start, end);
					if (!text.trim() || text.length > 8000) return showError('Select 1 to 8,000 characters.');
					if (drafts.length === 20) return showError('Review up to 20 excerpts at a time.');
					if (drafts.some(d => d.turn === turn && d.start === offset)) return showError('An excerpt starting here is already selected.');
					drafts.push({ turn, start: offset, original: text, text, label: 'reference' });
					status.textContent = 'Excerpt added for review.';
					update();
				};
				turns.append(row);
			}
			get('more').hidden = turns.childElementCount >= chat.messages.length;
		}
		get('more').onclick = more;
		more();
	}

	function review() {
		show('review');
		get('review-heading').textContent = 'Review ' + chat.provider + ' excerpts';
		get('drafts').replaceChildren();
		for (const draft of drafts) {
			const row = clone('draft'), field = row.querySelector('textarea'), label = row.querySelector('select');
			row.querySelector('span').textContent = speaker(draft.turn);
			row.querySelector('.ci-privacy').hidden = !sensitive(draft.turn.name);
			row.querySelector('.ci-quote').textContent = draft.original;
			row.querySelector('button').onclick = () => {
				drafts.splice(drafts.indexOf(draft), 1);
				row.remove();
				if (!drafts.length) show('select');
				else update();
			};
			label.value = draft.label;
			label.onchange = () => { draft.label = label.value; };
			field.value = draft.text;
			field.oninput = () => {
				draft.text = field.value;
				row.lastElementChild.hidden = !sensitive(draft.text);
				row.querySelector('details').open = draft.text !== draft.original;
				update();
			};
			field.oninput();
			get('drafts').append(row);
		}
	}

	function receipt() {
		show('receipt');
		const count = state => drafts.filter(d => d.result.status === state).length;
		const states = ['saved', 'skipped', 'conflicted', 'failed'];
		if (count('removed')) states.push('removed');
		get('counts').textContent = states.map(state => count(state) + ' ' + state).join(' · ');
		get('remove').hidden = !drafts.some(d => d.result.status === 'saved');
		get('results').replaceChildren();
		for (const { result, text, label, turn } of drafts) {
			const row = clone('result'), link = row.querySelector('a'), button = row.querySelector('button');
			row.firstElementChild.textContent = [result.status, label, speaker(turn)].join(' · ');
			row.querySelector('.ci-quote').textContent = text;
			const decision = result.decision && [result.decision.title, result.decision.text].filter(Boolean).join(' — ');
			row.querySelector('.small').textContent = [result.message, result.existing && 'Existing source: ' + result.existing, decision && 'Current decision: ' + decision].filter(Boolean).join(' ');
			if (result.id) {
				link.hidden = false;
				link.href = '/notes?open=' + encodeURIComponent(result.id);
			}
			if (result.token) {
				button.hidden = false;
				button.onclick = () => save(drafts.filter(d => d.result === result), button);
			}
			get('results').append(row);
		}
	}

	async function save(items, button) {
		if (busy) return;
		const excerpts = items.map(({ turn, start, text, label, result }) => ({
			message_id: turn.id, start, speaker: turn.speaker, name: sensitive(turn.name) ? undefined : turn.name, time: turn.time, text, label, acknowledge: result?.token,
		}));
		if (excerpts.reduce((n, item) => n + item.text.length, 0) > 50000) return showError('Select at most 50,000 characters in total.');
		// Keep the same batch only for a retry of the exact selection or its receipt.
		if (step === 'review') {
			const selection = JSON.stringify(excerpts);
			if (lastAttempt !== selection) import_id = crypto.randomUUID();
			lastAttempt = selection;
		}
		busy = true;
		button.disabled = true;
		dialog.querySelector('.modal-body').inert = true;
		status.textContent = 'Saving selected excerpts…';
		try {
			const { results } = await api('POST', endpoint, { import_id, project: project.value, provider: chat.provider, conversation_id: chat.id, excerpts });
			items.forEach((draft, i) => {
				draft.result = results[i];
				if (draft.result.id && draft.result.status === 'saved') updater.update({ detail: { _id: draft.result.id } });
			});
			lastAttempt = null;
			receipt();
		} catch {
			status.textContent = 'Could not confirm the save. Some notes may have been saved. Retry without changes to check.';
		} finally {
			busy = button.disabled = dialog.querySelector('.modal-body').inert = false;
			update();
		}
	}

	get('remove').onclick = async () => {
		if (busy || !await confirmAction('Remove this import?', 'Move only unchanged notes from this import to Trash.', 'Remove import')) return;
		busy = get('remove').disabled = true;
		try {
			const { removed, preserved } = await api('POST', endpoint + '/remove', { project: project.value, import_id });
			for (const item of removed) {
				updater.remove({ detail: item });
				for (const draft of drafts) if (draft.result.id === item._id) draft.result = { status: 'removed' };
			}
			receipt();
			get('remove').hidden = true;
			status.textContent = removed.length + ' removed · ' + preserved + ' preserved';
		} catch {
			showError('Could not remove the import. Please try again.');
		} finally {
			busy = get('remove').disabled = false;
		}
	};
	next.onclick = () => {
		if (step === 'select') review();
		else save(step === 'receipt' ? drafts.filter(d => d.result.status === 'failed') : drafts, next);
	};
	back.onclick = async () => {
		if (busy) return;
		if (step === 'review') show('select');
		else if (step === 'select') {
			const warning = lastAttempt ? 'Some notes may have been saved. Discarding this selection will leave those notes in place.' : 'Nothing has been saved.';
			if ((drafts.length || lastAttempt) && !await confirmAction('Discard selected excerpts?', warning, 'Discard')) return;
			drafts = [];
			lastAttempt = null;
			show('choose');
			list();
		} else modal.hide();
	};
	show('choose');
	modal.show();
	return () => modal.hide();
}

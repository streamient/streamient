const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 32;
const MAX_DEPTH = 64;
const MAX_CHATS = 10_000;
const MAX_MESSAGES = 250_000;
const MAX_TEXT = 100_000;
const INVALID_CHATGPT = 'This is not a supported ChatGPT conversations export.';

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validId(value) {
	return typeof value === 'string' && /^[\w.:-]{1,200}$/.test(value);
}

function readJson(source, error) {
	let depth = 0;
	let insideString = false;
	for (let index = 0; index < source.length; index++) {
		const character = source[index];
		if (insideString) {
			if (character === '\\') index++;
			else if (character === '"') insideString = false;
		} else if (character === '"') {
			insideString = true;
		} else if (character === '[' || character === '{') {
			if (++depth > MAX_DEPTH) throw new Error('The export exceeds the JSON nesting limit.');
		} else if (character === ']' || character === '}') {
			depth--;
		}
	}
	try {
		return JSON.parse(source.replace(/^\uFEFF/, ''));
	} catch {
		throw new Error(error);
	}
}

function isoTime(value) {
	const timestamp = typeof value === 'number' ? value * 1000
		: typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
	return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? new Date(timestamp).toISOString() : null;
}

function messageText(parts) {
	const text = parts.join('\n').replace(/\r\n?/g, '\n');
	if (text.length > MAX_TEXT) throw new Error('A message exceeds the 100,000-character limit.');
	return text;
}

function hidden(message) {
	const meta = message.metadata;
	return message.hidden || message.is_hidden || meta?.hidden || meta?.is_hidden || meta?.is_visually_hidden_from_conversation ||
		meta?.is_user_system_message || (message.recipient != null && message.recipient !== 'all');
}

function chatgptMessage(node, id, parent) {
	const message = node.message;
	const speaker = message?.author?.role;
	const content = message?.content;
	if (speaker !== 'user' && speaker !== 'assistant') return null;
	if (hidden(message)) return null;
	if (message.channel != null && message.channel !== 'final') return null;
	if (!['text', 'multimodal_text'].includes(content?.content_type) || !Array.isArray(content.parts)) return null;
	const text = messageText(content.parts.filter(part => typeof part === 'string'));
	if (!text.trim()) return null;
	const name = message.author.name;
	return { id, parent, speaker, ...(typeof name === 'string' && name.trim() && name.length <= 120 ? { name: name.trim() } : {}), time: isoTime(message.create_time), text };
}

function chatgptConversation(chat, mapping, id) {
	const childCounts = new Map();
	let omitted = 0;
	for (const [nodeId, node] of mapping) {
		if (!validId(nodeId) || !isObject(node) || !Object.hasOwn(node, 'parent')) throw new Error(INVALID_CHATGPT);
		if (node.message != null) {
			if (!isObject(node.message)) throw new Error(INVALID_CHATGPT);
			omitted++;
		}
		if (node.parent !== null) {
			if (!mapping.has(node.parent)) throw new Error('The ChatGPT export contains a missing parent message.');
			childCounts.set(node.parent, (childCounts.get(node.parent) || 0) + 1);
		}
	}

	const checked = new Set();
	const leaves = [];
	for (const [nodeId, node] of mapping) {
		if (node.children !== undefined) {
			if (!Array.isArray(node.children) || node.children.length !== (childCounts.get(nodeId) || 0) ||
				new Set(node.children).size !== node.children.length ||
				node.children.some(child => mapping.get(child)?.parent !== nodeId)) throw new Error(INVALID_CHATGPT);
		}
		if (!childCounts.has(nodeId)) leaves.push(nodeId);
		const path = new Set();
		for (let cursor = nodeId; cursor !== null && !checked.has(cursor); cursor = mapping.get(cursor).parent) {
			if (path.has(cursor)) throw new Error('The ChatGPT export contains a message cycle.');
			path.add(cursor);
		}
		for (const visited of path) checked.add(visited);
	}

	const title = typeof chat.title === 'string' && chat.title.trim() ? chat.title.trim().slice(0, 200) : null;
	const result = { provider: 'ChatGPT', id, title, time: isoTime(chat.create_time), messages: [], omitted };
	const tip = chat.current_node ?? (leaves.length === 1 ? leaves[0] : null);
	if (!mapping.has(tip)) return { ...result, ambiguous: true };

	const path = [];
	for (let cursor = tip; cursor !== null; cursor = mapping.get(cursor).parent) path.push(cursor);
	let parent = null;
	for (const nodeId of path.reverse()) {
		const message = chatgptMessage(mapping.get(nodeId), nodeId, parent);
		if (!message) continue;
		result.messages.push(message);
		result.omitted--;
		parent = nodeId;
	}
	return result;
}

function chatgptFiles(files) {
	if (files.length === 1 && /^conversations\.json$/i.test(files[0].name)) return files;
	const parts = [];
	for (const file of files) {
		const match = /^conversations([-_])(\d{1,5})\.json$/i.exec(file.name);
		if (!match) throw new Error('Select conversations.json or all numbered ChatGPT conversation files together.');
		parts.push({ file, separator: match[1], number: Number(match[2]), padded: match[2].startsWith('0') && match[2].length > 1 });
	}
	parts.sort((a, b) => a.number - b.number);
	const first = parts[0];
	// shortcut: a missing trailing part is detectable only if a future export supplies a manifest.
	if ((first.padded && first.number !== 0) || first.number > 1 ||
		parts.some((part, index) => part.separator !== first.separator || part.number !== first.number + index)) {
		throw new Error('The numbered ChatGPT export has missing, repeated, or mismatched parts.');
	}
	return parts.map(part => part.file);
}

const INVALID_CODEX = 'This is not a supported Codex session JSONL file.';
const CODEX_INJECTION = /<\/?(?:environment_context|user_instructions|system(?:_message)?|developer(?:_message)?|instructions|permissions(?:_instructions)?|internal_reasoning|reasoning|analysis|tool_(?:call|result|output)|user_shell_command)\b|\bAGENTS\.md instructions\b|^\s*#{1,6}\s*AGENTS\.md\b|^\s*Another language model started to solve this problem and produced a summary/im;
const PRIVATE_PATH = /\bfile:\/|(?:^|[^\w:/])\/\/[^\s/]+\/|(?:^|[^\w/])(?:\/(?!\/)[\w.%~\p{L}]|~[\w-]*[/\\]|\.{1,2}[/\\]|[a-z]:[/\\]|\\\\|\.[\w.-]+[/\\])/iu;

const RELATIVE_FILE = /(?:^|[^\w.-])[\w.-]+[/\\][\w.-]+(?:[/\\]|\.[\w-]+)/u;

function codexVisibleText(text) {
	if (CODEX_INJECTION.test(text)) return '';
	// Redact the entire line because local paths can contain spaces.
	return text.split('\n').map(line => {
		const local = line.replace(/https?:\/\/[^\s<>)]+/gi, '').replace(/%2f/ig, '/').replace(/%5c/ig, '\\').replace(/%3a/ig, ':');
		return PRIVATE_PATH.test(local) || RELATIVE_FILE.test(local) ? '[private path removed]' : line;
	}).join('\n');
}

function parseCodex(source) {
	let session;
	let omitted = 0;
	let records = 0;
	let parent = null;
	const messages = [];
	const ids = new Set();
	for (let offset = 0, line = 1; offset < source.length; line++) {
		const end = source.indexOf('\n', offset);
		const contents = source.slice(offset, end === -1 ? undefined : end).trim();
		offset = end === -1 ? source.length : end + 1;
		if (!contents) continue;
		if (++records > MAX_MESSAGES) throw new Error('The Codex export exceeds the 250,000-record limit.');
		const record = readJson(contents, 'The Codex session contains an invalid JSONL record.');
		if (!isObject(record) || typeof record.type !== 'string') throw new Error(INVALID_CODEX);

		const payload = record.payload;
		if (record.type === 'session_meta') {
			if (session || !validId(payload?.id)) throw new Error(INVALID_CODEX);
			session = { id: payload.id, time: isoTime(payload.timestamp ?? record.timestamp) };
			continue;
		}
		if (record.type !== 'response_item') continue;
		if (!isObject(payload)) throw new Error(INVALID_CODEX);
		omitted++;
		if (payload.type !== 'message' || !['user', 'assistant'].includes(payload.role) || !Array.isArray(payload.content)) continue;
		if (payload.phase != null && !['commentary', 'final_answer'].includes(payload.phase)) continue;
		if (payload.channel != null && !['commentary', 'final'].includes(payload.channel)) continue;
		if (hidden(record) || hidden(payload)) continue;
		const partType = payload.role === 'user' ? 'input_text' : 'output_text';
		const text = codexVisibleText(messageText(payload.content.filter(part => part?.type === partType && !hidden(part) && typeof part.text === 'string').map(part => part.text)));
		if (!text.trim()) continue;
		const id = validId(payload.id) && !payload.id.startsWith('codex:line:') ? payload.id : `codex:line:${line}`;
		if (ids.has(id)) continue;
		ids.add(id);
		messages.push({ id, parent, speaker: payload.role, time: isoTime(record.timestamp), text });
		parent = id;
		omitted--;
	}
	if (!session) throw new Error(INVALID_CODEX);
	return [{ provider: 'Codex', ...session, title: null, messages, omitted }];
}

async function fileText(file) {
	try {
		return await file.text();
	} catch {
		throw new Error('A selected export file could not be read.');
	}
}

export async function parseConversations(files) {
	const selected = Array.from(files);
	if (!selected.length || selected.length > MAX_FILES) throw new Error('Select between 1 and 32 export files.');
	let bytes = 0;
	for (const file of selected) {
		bytes += file.size;
		if (!Number.isSafeInteger(bytes) || bytes > MAX_BYTES) throw new Error('The selected files exceed the combined 64 MiB limit.');
	}
	if (selected.some(file => /\.jsonl$/i.test(file.name))) {
		if (selected.length !== 1) throw new Error('Select one Codex JSONL session file by itself.');
		return parseCodex(await fileText(selected[0]));
	}

	const chats = [];
	const ids = new Set();
	let messages = 0;
	for (const file of chatgptFiles(selected)) {
		const part = readJson(await fileText(file), 'The ChatGPT export contains invalid JSON.');
		if (!Array.isArray(part)) throw new Error(INVALID_CHATGPT);
		if (chats.length + part.length > MAX_CHATS) throw new Error('The export exceeds the 10,000-conversation limit.');
		for (const chat of part) {
			const id = chat?.conversation_id ?? chat?.id;
			if (!validId(id) || !isObject(chat.mapping)) throw new Error(INVALID_CHATGPT);
			if (ids.has(id)) throw new Error('The ChatGPT export contains a duplicate conversation.');
			ids.add(id);
			const entries = Object.entries(chat.mapping);
			messages += entries.length;
			if (messages > MAX_MESSAGES) throw new Error('The export exceeds the 250,000-message limit.');
			chats.push(chatgptConversation(chat, new Map(entries), id));
		}
	}
	if (!chats.length) throw new Error('The export does not contain any conversations.');
	return chats;
}

export function sensitive(text) {
	if (typeof text !== 'string') return false;
	return /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63})+\b/i.test(text)
		|| /\b\d{3}-\d{2}-\d{4}\b|(?:^|[^\d])\+\d(?:[(). -]*\d){7,14}\b|\b\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b|\b\d(?:[ -]*\d){12,18}\b/.test(text)
		|| /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[A-Za-z0-9_-]{16,}\b/.test(text)
		|| /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:^|[^A-Z0-9])(?:password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret)\b["']?\s*[:=]\s*["']?[^\s"']+/i.test(text)
		|| /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:]{1,256}:[^\s/@]{1,256}@/i.test(text);
}

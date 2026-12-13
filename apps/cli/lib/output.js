const DEFAULT_COLUMNS = ['id', 'name', 'title', 'subject', 'status', 'mailbox', 'project_id', 'description'];
const SEARCH_COLUMNS = ['collection', 'id', 'title', 'subject', 'excerpt', 'url', 'path', 'project_id'];
const PAGINATION_FIELDS = ['page', 'found', 'has_more', 'next_page', 'next_cursor', 'out_of'];

function searchCollection(tool) {
	if (tool === 'recall_memory') return 'memory';
	if (tool?.startsWith('search_') && tool !== 'search_knowledge') return tool.slice('search_'.length);
}

function displayValue(value) {
	if (value === null || value === undefined) return '';
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

function truncate(value, length = 80) {
	const text = displayValue(value).replace(/\s+/g, ' ');
	return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export class OutputWriter {
	constructor({ stdout = process.stdout, stderr = process.stderr, secrets = [] } = {}) {
		this.stdout = stdout;
		this.stderr = stderr;
		this.secrets = secrets.filter(Boolean);
	}

	addSecret(secret) {
		if (secret && !this.secrets.includes(secret)) this.secrets.push(secret);
	}

	write(value, { pretty = false, table = false, tool } = {}) {
		if (table && (tool?.startsWith('search_') || tool === 'recall_memory')) {
			const search = this.renderSearchTable(value, searchCollection(tool));
			if (search !== undefined) return this.writeText(search);
		}
		if (table && tool === 'list_emails' && Array.isArray(value?.emails)) {
			const pagination = Object.entries({ has_more: value.has_more, next_cursor: value.next_cursor, next_page: value.next_page });
			const details = pagination.filter(([, item]) => item !== null && item !== undefined).map(([key, item]) => `${key}: ${item}`);
			return this.writeText([this.renderTable(value.emails), ...(details.length ? ['', ...details] : [])].join('\n'));
		}
		if (table && typeof value?.next_cursor === 'string') {
			const { next_cursor, ...rows } = value;
			return this.writeText(`${this.renderTable(rows)}\n\nnext_cursor: ${next_cursor}`);
		}
		if (table) return this.writeText(this.renderTable(value));
		return this.writeText(JSON.stringify(value === undefined ? null : value, null, pretty ? 2 : 0));
	}

	writeError(error, { pretty = false } = {}) {
		const payload = { error: { code: error.code, message: error.message } };
		if (error.details !== undefined) payload.error.details = error.details;
		this.stderr.write(`${this.redact(JSON.stringify(payload, null, pretty ? 2 : 0))}\n`);
	}

	writeText(value) {
		this.stdout.write(`${this.redact(String(value))}\n`);
	}

	redact(value) {
		let output = value;
		for (const secret of this.secrets) output = output.split(secret).join('[REDACTED]');
		return output;
	}

	renderSearchTable(value, collection) {
		const root = Array.isArray(value) || Array.isArray(value?.hits);
		const entries = root ? [[collection, value]] : Object.entries(value || {}).filter(([, item]) => Array.isArray(item?.hits) || Array.isArray(item));
		if (!entries.length && !value?.next_cursor) return;

		const rows = [];
		const details = [];
		for (const [name, result] of entries) {
			const hits = Array.isArray(result) ? result : result.hits;
			for (const hit of hits) rows.push({ ...hit, ...(name ? { collection: name } : {}) });
			const fields = PAGINATION_FIELDS.filter((key) => result[key] !== null && result[key] !== undefined);
			if (fields.length) details.push([name, ...fields.map((key) => `${key}: ${result[key]}`)].filter(Boolean).join('  '));
		}
		if (!root && value?.next_cursor) details.push(`next_cursor: ${value.next_cursor}`);
		return [this.renderTable(rows, SEARCH_COLUMNS), ...(details.length ? ['', ...details] : [])].join('\n');
	}

	renderTable(value, preferred = DEFAULT_COLUMNS) {
		const rows = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.entries(value).map(([key, item]) => ({ key, value: item })) : [{ value }];
		if (!rows.length) return '(no results)';
		const objects = rows.map((row) => row && typeof row === 'object' && !Array.isArray(row) ? row : { value: row });
		const keys = [...new Set(objects.flatMap((row) => Object.keys(row)))];
		const columns = [...preferred.filter((key) => keys.includes(key)), ...keys.filter((key) => !preferred.includes(key))].slice(0, 8);
		const widths = columns.map((column) => Math.max(column.length, ...objects.map((row) => truncate(row[column]).length)));
		const line = (row) => columns.map((column, index) => truncate(row[column]).padEnd(widths[index])).join('  ').trimEnd();
		return [line(Object.fromEntries(columns.map((column) => [column, column]))), widths.map((width) => '-'.repeat(width)).join('  '), ...objects.map(line)].join('\n');
	}
}


// Only protocol codes and locally authored messages can cross the MCP boundary.
const knownCodes = new Map([
	['search_changed', 'Search results changed or a page was incomplete. Discard prior pages and restart the search from page 1.'],
	['invalid_cursor', 'The search cursor is invalid or expired. Restart from page 1.'],
	['invalid_attachment_window', 'Enable include_attachment_text and check attachment_offset and attachment_limit.'],
	['checkpoint_conflict', 'Checkpoint changed. Call read_checkpoint and reconcile before retrying.'],
	['decision_conflict', 'Decision changed or the transition is unavailable. Call read_decision before retrying.'],
	['decision_history_full', 'Decision history reached its storage limit.'],
	['stale_record', 'Record changed. Read it again and check its latest updated_at before editing or deleting.'],
	['email_in_trash', 'Email already in Trash. Restore it in Streamient before retrying.'],
	['email_already_exists', 'Email already stored. Use search_emails or list_emails to find the existing message.'],
	['invalid_activity_cursor', 'Call read_project_activity again with the same project_id and omit cursor.'],
	['invalid_email_cursor', 'Restart list_emails from page 1 with the same filters.'],
	['invalid_tags', 'Check tag lengths and remove invalid tags.'],
	['idempotency_conflict', 'This key was already used with different input. Check the original create request.'],
	['idempotency_record_unavailable', 'The original record is no longer available. Check before creating another.'],
	['unsupported_retrieval_version', 'The Streamient API version changed. Reconnect before retrying.'],
	['empty_note_update', 'Supply at least one note field to update.'],
	['empty_memory_update', 'Supply at least one memory field to update.'],
	['empty_url_update', 'Supply at least one URL field to update.'],
	['note_content_required', 'Use content to edit an HTML-backed note.'],
	['markdown_requires_linked_note', 'Only linked Obsidian notes accept markdown_content. Use content for other notes.'],
	['mixed_markdown_update', 'Send markdown_content alone. Edit the title and tags in its frontmatter.'],
	['markdown_required', 'Read the original Markdown and send markdown_content with its frontmatter.'],
	['obsidian_sync_unavailable', 'Obsidian sync is unavailable. Check sync settings before editing.'],
	['projection_changed', 'The synced record changed. Read it again before editing.'],
]);

const failures = new Map([
	[400, ['invalid_request', 'Check the tool arguments.']],
	[401, ['unauthorized', 'Invalid access token. Reconnect to Streamient.']],
	[403, ['forbidden', 'Access denied. Check permissions.']],
	[404, ['not_found', 'Record not found. Check the ID and project.']],
	[409, ['conflict', 'Conflict. Read the record again before editing.']],
	[413, ['payload_too_large', 'Reduce the request size.']],
	[422, ['invalid_request', 'Check the tool arguments.']],
	[429, ['rate_limited', 'Rate limit exceeded. Wait before retrying.']],
]);

export function retryAfterSeconds(value, fallback = 1) {
	if (!value) return fallback;
	const delay = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
	return Number.isSafeInteger(delay) && delay > 0 ? delay : fallback;
}

// Read only enough to identify supported errors. Never buffer an arbitrary
// proxy error page, or return its message, URL, stack or request details.
async function responseCode(response) {
	const reader = response.body?.getReader();
	if (!reader) return;
	try {
		const bytes = Buffer.alloc(4096);
		let length = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) return JSON.parse(bytes.toString('utf8', 0, length))?.code;
			if (length + value.length > bytes.length) return;
			bytes.set(value, length);
			length += value.length;
		}
	} catch {
		// Non-JSON errors use the generic status message.
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export class ApiError extends Error {
	constructor(method, status, apiCode, retryAfter) {
		const [code, message] = knownCodes.has(apiCode) ? [apiCode, knownCodes.get(apiCode)] : failures.get(status) || ['api_error', 'Streamient API request failed.'];
		super(`API ${method} failed (${status}). ${message}`);
		this.code = code;
		this.status = status;
		this.retryAfter = retryAfter;
	}

	static async fromResponse(method, response) {
		const inspectCode = response.status === 400 || response.status === 409;
		const apiCode = inspectCode ? await responseCode(response) : undefined;
		if (!inspectCode) await response.body?.cancel().catch(() => {});
		const retry = response.headers.get('retry-after');
		const delay = response.status === 429 || retry ? retryAfterSeconds(retry) : undefined;
		return new ApiError(method, response.status, apiCode, delay);
	}
}

export function toolError(tool, code, error, { status, retryAfter } = {}) {
	const text = JSON.stringify({ success: false, tool, code, error, status, retry_after_seconds: retryAfter });
	return { content: [{ type: 'text', text }], isError: true };
}

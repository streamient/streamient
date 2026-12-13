import { z } from 'zod';
import { compactMetadata } from './search-results.js';
import { sanitizeDeep } from '../../../modules/text_sanitize.js';

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
export const WRITE_INTERNAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const OVERWRITE_INTERNAL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export const MCP_JSON_OUTPUT_SCHEMA = {
	data: z.any(),
};

const INTERNAL_OUTPUT_FIELDS = new Set([
	'__v',
	'actions',
	'auth_token',
	'export_pending',
	'html',
	'index_claim',
	'index_cleanup_claims',
	'synced_version',
	'git_imported_at',
	'pending_version',
	'pending_commit',
	'pending_sha',
	'ticket',
	'normalized_url',
	'og_image',
	'screenshot',
	'screenshot_url',
	'page_project_pending',
	'page_cleanup_pending',
	'crawl_claim',
	'crawl_claim_expires_at',
	'crawl_resync',
	'crawl_step',
	'crawl_frontier',
	'crawl_visited',
	'host_id',
	'owner',
	'is_active',
	'is_indexed',
	'email_filter',
	'embedding',
	'raw_hash',
	'html_content',
	'html_content_has_remote_images',
	'attachment_text_content',
	'message_id',
	'in_reply_to',
	'chunk_count',
	'chunk_index',
	'vector_distance',
	'createdAt',
	'updatedAt',
	'created_at',
	'updated_at',
	'trashed_at',
	'crawled_at',
]);

function isPlainObject(value) {
	if (value === null || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function normalizeId(value) {
	if (value === null || value === undefined) return value;
	if (typeof value === 'object' && typeof value.toString === 'function') return value.toString();
	return value;
}

export function sanitizeMcpOutput(value, { versioned = false, emailDates = false } = {}) {
	if (Array.isArray(value)) return value.map((item) => sanitizeMcpOutput(item, { versioned, emailDates }));
	if (!isPlainObject(value)) return sanitizeDeep(value);

	const out = {};
	for (const [key, val] of Object.entries(value)) {
		if (val === undefined) continue;
		if (key === '_id') {
			if (out.id === undefined) out.id = sanitizeDeep(normalizeId(val));
			continue;
		}
		if (key === 'project') {
			out.project_id = sanitizeDeep(normalizeId(val?._id || val));
			continue;
		}
		if (INTERNAL_OUTPUT_FIELDS.has(key)) continue;
		out[key] = sanitizeMcpOutput(val, { emailDates });
	}
	if (emailDates || versioned) {
		for (const key of emailDates ? ['created', 'updated'] : ['updated']) {
			const raw = value[`${key}At`] ?? value[`${key}_at`];
			const seconds = emailDates && typeof raw === 'number' && raw > 0;
			if (!seconds && typeof raw !== 'string' && !(raw instanceof Date)) continue;
			const date = new Date(seconds ? raw * 1000 : raw);
			if (Number.isFinite(date.getTime())) out[`${key}_at`] = date.toISOString();
		}
	}
	return out;
}

export function mcpJson(value, options) {
	const structuredContent = {
		data: sanitizeMcpOutput(value, options),
	};
	return { content: [], structuredContent };
}

export const writeResponseSchema = {
	return_full: z.boolean().optional().describe('Return the full saved record instead of a compact receipt'),
};

export function compactWrite({ _id, title, project, updatedAt, is_indexed, duplicate, sync_warning, metadata_truncated }) {
	return compactMetadata({ _id, title, project, updatedAt, is_indexed, duplicate, sync_warning, metadata_truncated });
}

export function compactEmailWrite({ _id, project, subject, createdAt, updatedAt, is_indexed, link_warning, metadata_truncated }) {
	return compactMetadata({ _id, project, subject, createdAt, updatedAt, is_indexed, link_warning, metadata_truncated });
}

export function mcpIndexedWrite(value, options) {
	return mcpJson(typeof value.is_indexed === 'boolean' ? { ...value, search_pending: !value.is_indexed } : value, options);
}

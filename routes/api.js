import { RECORD_VERSION } from '../apps/mcp/tools/retrieval.js';
import { compactEmailWrite, compactWrite } from '../apps/mcp/tools/output.js';
import { requestEmailChange } from '../services/profile_email_service.js';
import { compactMetadata, slimChatResults, MCP_RETRIEVAL_VERSION } from '../apps/mcp/tools/search-results.js';
import { attachItemHtml } from '../modules/item_html.js';
import { Router } from 'express';
import { verifySync } from 'otplib';
import { avatarStyleValues } from '../modules/avatar.js';
import { requireAuth, requireOAuthScopes } from '../middleware/auth.js';
import { initializeSessionTenant, requireTenant, Tenant } from '../modules/tenancy.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formidable } from 'formidable';

import * as projectService from '../services/project_service.js';
import { canReadActivity, listProjectActivity } from '../services/project_activity_service.js';
import * as noteService from '../services/note_service.js';
import { importConversationExcerpts, removeConversationImport } from '../services/conversation_import_service.js';
import { getMarkdownContent } from '../services/obsidian_sync_service.js';
import { extractText } from '../services/import_service.js';
import { detectFileType } from '../modules/file_detect.js';
import { changeDecision, readDecision, readDecisionHistory, readDecisionMemory } from '../services/decision_service.js';
import { findTaskCheckpoint, setTaskCheckpoint } from '../services/task_checkpoint_service.js';
import { isDecisionRef } from '../modules/decision_search.js';
import * as memoryService from '../services/memory_service.js';
import { listIssues, getIssue, runScan, resolveIssue } from '../services/memory_health_service.js';
import * as urlService from '../services/url_service.js';
import * as emailIngestService from '../services/email_ingest_service.js';
import { parseStreamChunks } from '../modules/llm_client.js';
import { searchKnowledge, aiChatSearch, processChat, processChatStream, friendlyChatError } from '../services/ai_chat_service.js';
import { quickSearchKnowledge } from '../services/quick_search_service.js';
import { SearchResults } from '../modules/search_results.js';
import { SearchFilters } from '../modules/search_filters.js';
import { hasRequiredScopes } from '../modules/oauth.js';
import { renderFile } from 'pug';
import { listConversations, getConversationPage, deleteConversation } from '../modules/typesense.js';
import * as trashService from '../services/trash_service.js';
import { crawlSite } from '../modules/crawler.js';
import { getProjectCounts } from '../services/project_service.js';
import { reindexHost, getReindexStatus, searchMcp, searchCollection, getIndexedPage, listIndexedPages, cleanupDisabledPages, removeDocumentsByFilter } from '../modules/typesense.js';
import { emitToTenant } from '../modules/socket.js';
import mongoose, { queryForSave, textWindowProjection } from '../model/mongoose.js';
import { Note } from '../model/note.js';
import { Project } from '../model/project.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { ObsidianFile } from '../model/obsidian_file.js';
import { User } from '../model/user.js';
import { UserPasskey } from '../model/user_passkey.js';
import * as graphService from '../services/graph_service.js';
import * as exportService from '../services/export_service.js';
import * as auditService from '../services/audit_service.js';
import * as gitSyncService from '../services/git_sync_service.js';
import * as oauthService from '../services/oauth_service.js';
import * as teamService from '../services/team_service.js';
import * as byoAiService from '../services/byo_ai_service.js';
import * as whiteLabelService from '../services/white_label_service.js';
import { getBillingUserForHost, hasProFeatureAccess, isPaidPlan, effectiveResourceLimits, isAtLimit, countWorkspaceMembers } from '../services/subscription_access_service.js';
import { createAiDailyLimiter } from '../middleware/rate_limit.js';
import { decorateEmailForClient } from '../modules/email_display.js';
import config from '../config.js';
import crypto from 'node:crypto';
import { createLogger } from '../modules/logger.js';
import { isSupportedTimezone } from '../modules/timezones.js';
import mobileApiRouter from './mobile_api.js';
import obsidianApiRouter from './obsidian_api.js';
import { streamientDemoApiMiddleware } from '../services/streamient_demo_service.js';
import { publicSessionId, revokeUserSession, revokeOtherUserSessions } from '../services/user_session_service.js';
import { disconnectSessionSockets } from '../modules/socket.js';

const log = createLogger('api');

const router = Router();

router.use(requireAuth, requireTenant);
router.use(streamientDemoApiMiddleware);

async function hasScopedTokenAccess(req) {
	if (!req.isHosted) return true;
	const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan').lean();
	return tenant && hasProFeatureAccess(req.billingUser, tenant.plan, true);
}

// Free is a permanent, fully-usable plan, so the API is not subscription-gated.
// For hosted requests we resolve the billing user for per-feature gates and quotas.
router.use(async (req, res, next) => {
	if (req.isHosted) {
		try {
			req.billingUser = await getBillingUserForHost(req.host_id, req.userId);
		} catch (err) {
			log.error({ err, host_id: req.host_id }, 'Billing user resolution error');
			req.billingUser = null;
		}
		if (req.tokenScope && !await hasScopedTokenAccess(req)) return res.status(403).json({ error: 'Scoped access tokens require Pro or Team.', code: 'pro_required' });
	}
	next();
});

router.use((req, res, next) => {
	if (req.headers['x-mcp-client']) res.set('X-Streamient-Retrieval-Version', String(MCP_RETRIEVAL_VERSION));
	if (req.authMethod === 'oauth-api' && !req.path.startsWith('/mobile') && !req.path.startsWith('/obsidian')) return res.status(403).json({ error: 'OAuth tokens may access only their application routes' });
	next();
});

router.use('/mobile', mobileApiRouter);
router.use('/obsidian', obsidianApiRouter);

function auditCtx(req) {
	// old header name still sent by not-yet-updated browser extensions
	const skipExternalSyncHeader = req.headers['x-streamient-skip-external-sync'] ?? req.headers['x-kumbukum-skip-external-sync'];
	return {
		user_id: req.userId,
		channel: req.headers['x-mcp-client'] ? 'mcp' : (req.authMethod === 'session' ? 'web' : 'api'),
		token_label: req.tokenLabel,
		compact: req.query?.mcp === 'compact' || req.query?.mcp === 'true',
		mcp_client: req.headers['x-mcp-client'],
		ip: req.ip,
		user_agent: req.headers['user-agent'],
		skipExternalSync: skipExternalSyncHeader === true || skipExternalSyncHeader === 'true' || skipExternalSyncHeader === '1' || skipExternalSyncHeader === 'helpmonks',
	};
}

function requireTeamManager(req, res, next) {
	if (!teamService.canManageTeam(req.memberRole)) {
		return res.status(403).json({ error: 'Team admin access is required' });
	}
	next();
}

function requireRestrictedSettingsAccess(req, res, next) {
	if (teamService.canManageTeam(req.memberRole)) return next();
	return res.status(403).json({ error: 'Account admin access is required' });
}

function requireProjectSettingsAccess(req, res, next) {
	if (teamService.canManageTeam(req.memberRole)) return next();
	return res.status(403).json({ error: 'Project settings admin access is required' });
}

function sendWhiteLabelError(res, err, fallback = 'White-label settings failed') {
	const status = err?.status || 500;
	const payload = {
		error: err?.message || fallback,
	};
	if (err?.code) payload.code = err.code;
	if (err?.details) payload.details = err.details;
	if (err?.settings) payload.settings = err.settings;
	return res.status(status).json(payload);
}

function isByoAiSettingsAccessEnabled(req) {
	// All hosted plans support managed keys and BYOK.
	return req.isHosted || config.env !== 'production';
}

async function requireByoAiAccess(req, res, next) {
	if (isByoAiSettingsAccessEnabled(req)) return next();
	return res.status(403).json({ error: 'BYO AI keys are configured through environment variables in self-hosted installs' });
}

// ---- Stored tenant resource limits (hosted only; 0 = unlimited) ----

async function requireProjectQuota(req, res, next) {
	const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan limit_projects limit_users project_limit_override user_limit_override').lean();
	const limits = effectiveResourceLimits(tenant, req.isHosted, req.billingUser);
	if (limits.projects) {
		const count = await projectService.countActiveProjects(req.host_id);
		if (isAtLimit(limits.projects, count)) {
			return res.status(403).json({
				error: `Project limit reached. This account allows ${limits.projects} project${limits.projects === 1 ? '' : 's'}.`,
				code: 'ACCOUNT_LIMIT',
				limit: 'projects',
			});
		}
	}
	next();
}

async function reachedMemberLimit(req) {
	if (!req.isHosted) return 0;
	const tenant = await Tenant.findOne({ host_id: req.host_id }).select('owner plan limit_projects limit_users user_limit_override limit_ai_workflows_per_day +billing_free_limits').lean();
	const { users } = effectiveResourceLimits(tenant, true, req.billingUser);
	return users && isAtLimit(users, await countWorkspaceMembers(req.host_id, tenant?.owner)) ? users : 0;
}

async function requireUserQuota(req, res, next) {
	const limit = await reachedMemberLimit(req);
	if (limit) {
		return res.status(403).json({
			error: `User limit reached. This account allows ${limit} user${limit === 1 ? '' : 's'}.`,
			code: 'ACCOUNT_LIMIT',
			limit: 'users',
		});
	}
	next();
}

// ---- Projects ----

router.get('/projects', async (req, res) => {
	const projects = await projectService.listProjects(req.host_id, { mcp: req.query.mcp === 'true' });
	res.json({ projects: req.query.mcp === 'true' ? projects.map(compactMetadata) : projects });
});

router.post('/projects', requireProjectQuota, async (req, res) => {
	const project = await projectService.createProject(req.userId, req.host_id, req.body, auditCtx(req), { isHosted: req.isHosted });
	res.status(201).json({ project });
});

router.get('/projects/:id', async (req, res) => {
	const project = await projectService.getProject(req.host_id, req.params.id, { mcp: req.query.mcp === 'true' });
	if (!project) return res.status(404).json({ error: 'Project not found' });
	res.json({ project });
});

router.get('/projects/:id/activity', requireOAuthScopes('mcp:read'), async (req, res) => {
	res.set('Cache-Control', 'private, no-store');
	res.json(await listProjectActivity(req, req.params.id));
});

router.get('/projects/:id/settings', requireProjectSettingsAccess, async (req, res) => {
	const project = await projectService.getProject(req.host_id, req.params.id);
	if (!project) return res.status(404).json({ error: 'Project not found' });

	const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan').lean();
	const plan = tenant?.plan || 'free';
	const proOnlyFeatureEnabled = hasProFeatureAccess(req.billingUser, plan, req.isHosted);
	const obsidianSyncConfigured = config.obsidian.enabled && Boolean(config.obsidian.encryptionKey);
	const gitRepos = proOnlyFeatureEnabled ? await gitSyncService.listGitRepos(req.host_id, req.params.id).catch(() => []) : [];

	res.json({
		project,
		features: {
			git_sync: proOnlyFeatureEnabled,
			email_ingest: getEmailFeatureAccess(req),
			obsidian_sync: proOnlyFeatureEnabled,
			obsidian_sync_configured: obsidianSyncConfigured,
		},
		email_forward_domain: String(config.emailForwardDomain || '').trim().replace(/^@+/, ''),
		git_repos: gitRepos,
	});
});

router.get('/features', async (req, res) => {
	const includeDefault = req.query.default_project === '1';
	const [tenant, project] = await Promise.all([
		Tenant.findOne({ host_id: req.host_id }).select('plan').lean(),
		includeDefault ? Project.findOne({ host_id: req.host_id, is_active: true, is_default: true }).select('_id').lean() : null,
	]);
	const plan = tenant?.plan || 'free';
	const proOnlyFeatureEnabled = hasProFeatureAccess(req.billingUser, plan, req.isHosted);
	const activity = isPaidPlan(plan) && canReadActivity(req);
	res.json({ mcp_retrieval_version: MCP_RETRIEVAL_VERSION, default_project_id: includeDefault ? project?._id ?? null : undefined, features: { ...(!req.mcpAppRestricted ? { task_checkpoints: true } : {}), ...(activity && { project_activity: true }), email_ingest: getEmailFeatureAccess(req), git_sync: proOnlyFeatureEnabled, obsidian_sync: proOnlyFeatureEnabled, obsidian_sync_configured: config.obsidian.enabled && Boolean(config.obsidian.encryptionKey) } });
});

router.put('/projects/:id', requireProjectSettingsAccess, async (req, res) => {
	const project = await projectService.updateProject(req.host_id, req.params.id, req.body, auditCtx(req));
	if (!project) return res.status(404).json({ error: 'Project not found' });
	res.json({ project });
});

router.post('/projects/:id/email-filter/apply', requireProjectSettingsAccess, requireEmailFeatureAccess, async (req, res) => {
	try {
		const result = await emailIngestService.applyProjectEmailFilterToInbox(req.host_id, req.params.id, auditCtx(req));
		if (!result) return res.status(404).json({ error: 'Project not found' });
		res.json({ result });
	} catch (err) {
		log.error({ err, host_id: req.host_id, project_id: req.params.id }, 'Project email filter apply error');
		res.status(400).json({ error: err.message || 'Email filter apply failed' });
	}
});

router.delete('/projects/:id', requireProjectSettingsAccess, async (req, res) => {
	try {
		const project = await projectService.deleteProject(req.host_id, req.params.id, auditCtx(req));
		if (!project) return res.status(404).json({ error: 'Project not found' });
		res.json({ message: 'Project deleted' });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

// ---- Git Sync ----

async function requireGitSyncAccess(req, res, next) {
	const tenant = await Tenant.findOne({ host_id: req.host_id }).select('plan').lean();
	const plan = tenant?.plan || 'free';
	const enabled = hasProFeatureAccess(req.billingUser, plan, req.isHosted);
	if (!enabled) {
		return res.status(403).json({ error: 'Git sync requires Pro or Team.' });
	}
	next();
}

function getEmailFeatureAccess(req) {
	return req.authMethod !== 'mcp-bridge' || hasRequiredScopes(req.oauthScopes, ['mcp:email']);
}

function requireEmailFeatureAccess(req, res, next) {
	const enabled = getEmailFeatureAccess(req);
	if (!enabled) {
		return res.status(403).json({ error: 'Email access required' });
	}
	next();
}

router.get('/projects/:id/git-repos', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const repos = await gitSyncService.listGitRepos(req.host_id, req.params.id);
	res.json({ repos });
});

router.post('/projects/:id/git-repos', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	try {
		const repo = await gitSyncService.createGitRepo(req.userId, req.host_id, {
			...req.body,
			project: req.params.id,
		}, auditCtx(req));
		res.status(201).json({ repo });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

router.get('/git-repos/:id', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const repo = await gitSyncService.getGitRepo(req.host_id, req.params.id);
	if (!repo) return res.status(404).json({ error: 'Git repo not found' });
	res.json({ repo });
});

router.put('/git-repos/:id', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const repo = await gitSyncService.updateGitRepo(req.host_id, req.params.id, req.body, auditCtx(req));
	if (!repo) return res.status(404).json({ error: 'Git repo not found' });
	res.json({ repo });
});

router.delete('/git-repos/:id', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const repo = await gitSyncService.deleteGitRepo(req.host_id, req.params.id, auditCtx(req));
	if (!repo) return res.status(404).json({ error: 'Git repo not found' });
	res.json({ message: 'Git repo deleted' });
});

router.post('/git-repos/:id/sync', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	try {
		if (req.body?.background === true) {
			const summary = await gitSyncService.startSyncRepo(req.params.id, req.userId, req.host_id, auditCtx(req));
			return res.status(202).json({ message: 'Sync started', summary });
		}
		const summary = await gitSyncService.syncRepo(req.params.id, req.userId, req.host_id, auditCtx(req));
		res.json({ message: 'Sync complete', summary });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

router.get('/git-repos/:id/logs', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const logs = await gitSyncService.listSyncLogs(req.host_id, req.params.id, req.query.limit);
	if (!logs) return res.status(404).json({ error: 'Git repo not found' });
	res.json({ logs });
});

router.get('/git-repos/:id/status', requireProjectSettingsAccess, requireGitSyncAccess, async (req, res) => {
	const repo = await gitSyncService.getGitRepo(req.host_id, req.params.id);
	if (!repo) return res.status(404).json({ error: 'Git repo not found' });
	res.json({
		status: repo.last_sync_status,
		last_synced_at: repo.last_synced_at,
		last_commit_synced_at: repo.last_commit_synced_at,
		last_commit_sha: repo.last_commit_sha,
		summary: repo.last_sync_summary,
		runs: repo.sync_runs || [],
		error: repo.last_sync_error || undefined,
	});
});

// ---- Notes ----

for (const [suffix, action] of [['', importConversationExcerpts], ['/remove', removeConversationImport]]) {
	router.post('/notes/conversation-import' + suffix, requireOwnBrowserSession, async (req, res) => {
		if (req.authMethod !== 'session') return res.status(403).json({ error: 'Sign in from a browser to import excerpts.' });
		if (!req.is('application/json')) return res.status(415).json({ error: 'Use application/json.' });
		res.set('Cache-Control', 'no-store');
		try {
			res.json(await action(req, req.body, { ...auditCtx(req), channel: 'web', mcp_client: undefined, compact: true }));
		} catch (error) {
			if ([400, 403, 404].includes(error.status)) return res.status(error.status).json({ error: error.message });
			log.error({ error_code: error.code }, 'Conversation import request failed');
			res.status(500).json({ error: 'Could not complete the conversation import request. Try again.' });
		}
	});
}

// A keyed retry must never fall through to an older, unconditional create.
for (const [path, field, create] of [['/notes', 'note', noteService.createNote], ['/memories', 'memory', memoryService.storeMemory]]) {
	const save = (keyed) => async (req, res) => {
		const ctx = auditCtx(req);
		const { idempotency_key, ...data } = req.body;
		if (keyed && (ctx.channel !== 'mcp' || idempotency_key === undefined)) return res.status(400).json({ code: 'invalid_idempotency_key', error: 'Supply a key and X-MCP-Client.' });
		if (keyed) ctx.idempotency_key = idempotency_key;
		const record = await create(req.userId, req.host_id, data, ctx);
		res.status(record.duplicate ? 200 : 201).json({ [field]: req.query?.mcp === 'compact' ? compactWrite(record) : record });
	};
	router.post(path, save(false));
	router.post(path + '/idempotent', save(true));
}

function validateVersion(req, res, next) {
	const version = req.body?.expected_updated_at;
	if (version !== undefined && !RECORD_VERSION.safeParse(version).success) return res.status(400).json({ error: 'expected_updated_at must be a timestamp' });
	next();
}

router.get('/notes', async (req, res) => {
	const notes = await noteService.listNotes(req.host_id, req.query.project, {
		page: parseInt(req.query.page, 10) || 1,
		limit: parseInt(req.query.limit, 10) || 50,
		offset: req.query.offset,
		mcp: req.query.mcp === 'true',
	});
	res.json({ notes: req.query.mcp === 'true' ? notes.map(compactMetadata) : notes });
});

router.get('/notes/:id', async (req, res) => {
	const { mcp, range } = readOptions(req.query);
	const note = await noteService.getNote(req.host_id, req.params.id, { mcp, range });
	if (!note) return res.status(404).json({ error: 'Note not found' });
	if (range) return res.json({ note: compactMetadata(textRange(note, range)) });
	if (req.query.include_markdown === 'true' && note.obsidian_source?.file_id && !note.sync_warning) {
		const markdown_content = await getMarkdownContent(req.host_id, note.obsidian_source.file_id);
		if (req.query.mcp === 'true' && typeof markdown_content === 'string') {
			const { content, text_content, ...metadata } = note;
			return res.json({ note: { ...metadata, markdown_content } });
		}
		return res.json({ note: { ...note, markdown_content } });
	}
	res.json({ note });
});

router.put('/notes/:id', validateVersion, async (req, res) => {
	try {
		const note = await noteService.updateNote(req.host_id, req.params.id, req.body, { ...auditCtx(req), expected_updated_at: req.body.expected_updated_at });
		if (!note && req.body.expected_updated_at) return res.status(409).json({ code: 'stale_record', error: 'Record changed. Read it again before editing.' });
		if (!note) return res.status(404).json({ error: 'Note not found' });
		res.json({ note: req.query?.mcp === 'compact' ? compactWrite(note) : note });
	} catch (error) {
		if (['empty_note_update', 'markdown_requires_linked_note', 'note_content_required'].includes(error.code)) return res.status(400).json({ error: error.message, code: error.code });
		if (['markdown_required', 'obsidian_sync_unavailable', 'stale_record', 'projection_changed'].includes(error.code)) return res.status(409).json({ error: error.message, code: error.code });
		throw error;
	}
});

router.post('/notes/search', async (req, res) => {
	if (req.body.options?.mcp === true) return res.json({ results: await searchMcp(req.host_id, req.body, { signal: responseSignal(res), type: 'notes' }) });
	const filters = SearchFilters.parse(req.body);
	if (filters.tags.length || filters.types || req.body.page) {
		const data = await new SearchResults(req.host_id).list({ ...filters, page: req.body.page, per_page: req.body.options?.perPage }, ['notes']);
		return res.json({ results: data.results.notes || { found: 0, page: data.page, hits: [] } });
	}
	const options = { ...(req.body.options || {}) };
	if (filters.project_id) options.filter_by = SearchFilters.typesense(filters);
	const results = await noteService.searchNotes(req.host_id, req.body.query, options);
	res.json({ results });
});

// ---- Memory Health ----

router.get('/memory-health', async (req, res) => res.json(await listIssues(req)));
router.get('/memory-health/:id', async (req, res) => res.json(await getIssue(req)));
router.post('/memory-health/scan', async (req, res) => res.json(await runScan(req)));
router.post('/memory-health/:id', async (req, res, next) => {
	const result = await resolveIssue(req);
	if (req.get('X-Memory-Health-Fragment') !== '1') return res.json(result);
	res.render('ajax/memory_health_issue', result, (err, html) => err ? next(err) : res.json({ ...result, html }));
});

// ---- Decisions ----

router.use('/decisions', requireOAuthScopes('mcp:read'), function requireFullDecisionProfile(req, res, next) {
	if (req.mcpAppRestricted) return res.status(403).json({ error: 'Decision tools require the full MCP profile', code: 'restricted_profile' });
	next();
});

for (const [path, history] of [['/decisions/:key', false], ['/decisions/:key/history', true]]) {
	router.get(path, async (req, res) => {
		const { project_id, offset, limit } = req.query;
		const decision = history
			? await readDecisionHistory(req.host_id, project_id, req.params.key, { offset: offset === undefined ? undefined : Number(offset), limit: limit === undefined ? undefined : Number(limit) })
			: await readDecision(req.host_id, project_id, req.params.key);
		if (!decision) return res.status(404).json({ error: 'Decision not found' });
		res.json({ decision });
	});
}

for (const [method, path, revoke] of [['put', '/decisions/:key', false], ['post', '/decisions/:key/revoke', true]]) {
	router[method](path, requireOAuthScopes('mcp:write'), async (req, res) => {
		const decision = await changeDecision(req.host_id, req.userId, req.query.project_id, req.params.key, req.body, { revoke });
		res.json({ decision });
	});
}

// ---- Task checkpoints ----

router.use('/checkpoints', requireOAuthScopes('mcp:read'), function requireFullCheckpointProfile(req, res, next) {
	if (req.mcpAppRestricted) return res.status(403).json({ error: 'Checkpoint tools require the full MCP profile', code: 'restricted_profile' });
	next();
});

router.get('/checkpoints', async (req, res) => {
	res.json(await findTaskCheckpoint(req.host_id, req.query.project_id, req.query));
});

router.put('/checkpoints/:taskKey', requireOAuthScopes('mcp:write'), async (req, res) => {
	const receipt = await setTaskCheckpoint(req.host_id, req.query.project_id, req.params.taskKey, req.body);
	res.json({ receipt });
});

// ---- Memory ----

router.get('/memories', async (req, res) => {
	const memories = await memoryService.listMemories(req.host_id, req.query.project, {
		page: parseInt(req.query.page, 10) || 1,
		limit: parseInt(req.query.limit, 10) || 50,
		offset: req.query.offset,
		mcp: req.query.mcp === 'true',
	});
	res.json({ memories: req.query.mcp === 'true' ? memories.map(compactMetadata) : memories });
});

router.get('/memories/:id', requireOAuthScopes('mcp:read'), async (req, res) => {
	const { mcp, range } = readOptions(req.query);
	const decision = isDecisionRef(req.params.id);
	const memory = decision ? await readDecisionMemory(req.host_id, req.params.id) : await memoryService.getMemory(req.host_id, req.params.id, { mcp, range });
	if (!memory) return res.status(404).json({ error: 'Memory not found' });
	if (range && decision) {
		const { content, ...metadata } = memory;
		return res.json({ memory: compactMetadata(textRange({ ...metadata, text_content: content }, range)) });
	}
	if (range) return res.json({ memory: compactMetadata(textRange(memory, range)) });
	res.json({ memory });
});

router.put('/memories/:id', validateVersion, async (req, res) => {
	if (isDecisionRef(req.params.id)) return res.status(409).json({ error: 'Use the decision lifecycle endpoints.', code: 'decision_lifecycle_required' });
	try {
		const memory = await memoryService.updateMemory(req.host_id, req.params.id, req.body, { ...auditCtx(req), expected_updated_at: req.body.expected_updated_at });
		if (!memory && req.body.expected_updated_at) return res.status(409).json({ code: 'stale_record', error: 'Record changed. Read it again before editing.' });
		if (!memory) return res.status(404).json({ error: 'Memory not found' });
		res.json({ memory: req.query?.mcp === 'compact' ? compactWrite(memory) : memory });
	} catch (error) {
		if (['obsidian_sync_unavailable', 'stale_record', 'projection_changed'].includes(error.code)) return res.status(409).json({ error: error.message, code: error.code });
		throw error;
	}
});

router.post('/memories/search', requireOAuthScopes('mcp:read'), async (req, res) => {
	if (req.body.options?.mcp === true) return res.json({ results: await searchMcp(req.host_id, req.body, { signal: responseSignal(res), type: 'memory' }) });
	const filters = SearchFilters.parse(req.body);
	if (filters.tags.length || filters.types || req.body.page) {
		const data = await new SearchResults(req.host_id).list({ ...filters, page: req.body.page, per_page: req.body.options?.perPage }, ['memory']);
		return res.json({ results: data.results.memory || { found: 0, page: data.page, hits: [] } });
	}
	const options = { ...(req.body.options || {}) };
	if (filters.project_id) options.filter_by = SearchFilters.typesense(filters);
	// Raw Typesense expressions apply to indexed memories. Decision search uses structured filters.
	const decisionFilters = req.body.options?.filter_by || options.extra ? undefined : filters;
	const results = await memoryService.recallMemory(req.host_id, req.body.query, { ...options, decisionFilters });
	res.json({ results });
});

router.get('/memories/tags/suggest', async (req, res) => {
	const tags = await memoryService.suggestMemoryTags(req.host_id, {
		query: req.query.q || req.query.query,
		projectId: req.query.project || req.query.project_id,
		limit: req.query.limit,
	});
	res.json({ tags });
});

// ---- Emails ----

// ---- Project emails (storage only) ----

router.use('/emails', requireOAuthScopes('mcp:read', 'mcp:email'), requireEmailFeatureAccess);

router.get('/emails', async (req, res) => {
	if (req.query.mcp === 'true' && req.query.continuation === 'true') {
		const { project, cursor, page, limit, mailbox, label, offset } = req.query;
		const result = await emailIngestService.listEmailPage(req.host_id, project, { userId: req.userId, cursor, mailbox, label, page: page === undefined ? undefined : Number(page), limit: limit === undefined ? undefined : Number(limit), offset: offset === undefined ? undefined : Number(offset) });
		return res.json({ ...result, emails: result.emails.map(compactMetadata) });
	}
	const emails = await emailIngestService.listEmails(req.host_id, req.query.project, {
		page: parseInt(req.query.page, 10) || 1,
		limit: parseInt(req.query.limit, 10) || 50,
		offset: req.query.offset,
		mailbox: req.query.mailbox,
		label: req.query.label,
		mcp: req.query.mcp === 'true',
	});
	res.json({ emails: req.query.mcp === 'true' ? emails.map(compactMetadata) : emails.map(decorateEmailForClient) });
});

router.get('/emails/ids', async (req, res) => {
	const ids = await emailIngestService.listEmailIds(req.host_id, req.query.project, {
		mailbox: req.query.mailbox,
		label: req.query.label,
	});
	res.json({ ids });
});

router.post('/emails', async (req, res) => {
	try {
		const email = await emailIngestService.ingestEmail(req.userId, req.host_id, req.body, auditCtx(req));
		if (req.query?.mcp === 'true' && req.query.return_full === 'false') {
			return res.status(201).json({ email: compactEmailWrite(email) });
		}
		res.status(201).json({ email });
	} catch (err) {
		if (err.code === 'email_already_exists' || err.code === 'email_in_trash') return res.status(409).json({ error: err.message, code: err.code });
		res.status(400).json({ error: err.message });
	}
});

router.get('/emails/:id', requireOAuthScopes('mcp:read', 'mcp:email'), async (req, res) => {
	const { include_attachment_text: includeText, attachment_only: attachmentOnly, attachment_offset: offset, attachment_limit: limit } = req.query;
	if (includeText !== undefined && !['true', 'false'].includes(includeText)) return res.status(400).json({ code: 'invalid_attachment_window', error: 'include_attachment_text must be true or false.' });
	if (attachmentOnly !== undefined && !['true', 'false'].includes(attachmentOnly)) return res.status(400).json({ code: 'invalid_attachment_window', error: 'attachment_only must be true or false.' });
	if (attachmentOnly === 'true' && includeText !== 'true') return res.status(400).json({ code: 'invalid_attachment_window', error: 'Set include_attachment_text to true to read only attachment text.' });
	if (includeText !== 'true' && (offset !== undefined || limit !== undefined)) return res.status(400).json({ code: 'invalid_attachment_window', error: 'Set include_attachment_text to true to page attachment text.' });
	const range = includeText === 'true' ? parseTextRange(offset, limit) : null;
	if (includeText === 'true' && !range) return res.status(400).json({ code: 'invalid_attachment_window', error: 'Use attachment_offset >= 0 and attachment_limit from 1 to 20000.' });

	const { mcp, range: bodyRange } = readOptions(req.query);
	if (bodyRange && attachmentOnly === 'true') return res.status(400).json({ code: 'invalid_attachment_window', error: 'Omit body offsets for an attachment-only read.' });
	const email = await emailIngestService.getEmail(req.host_id, req.params.id, { mcp, range, bodyRange, attachmentOnly: attachmentOnly === 'true' });
	if (!email) return res.status(404).json({ error: 'Email not found' });
	const fields = bodyRange || attachmentOnly === 'true' ? email : decorateEmailForClient(email, { render: !mcp });
	if (bodyRange) fields.body_text = emailWindow(email.body_text, bodyRange);
	if (range) fields.attachment_text = emailWindow(email.attachment_text, range);
	res.json({ email: bodyRange || attachmentOnly === 'true' ? compactMetadata(fields) : fields });
});

router.get('/emails/:id/thread', async (req, res) => {
	const order = req.query.order === 'desc' ? 'desc' : 'asc';
	if (req.query.mcp === 'true') {
		const { page = '1', limit = '20' } = req.query;
		if (!validMcpLimit(limit, 50) || !validMcpLimit(page, Math.floor(Number.MAX_SAFE_INTEGER / Number(limit)))) return res.status(400).json({ error: 'Use a positive page and a limit from 1 to 50.' });
		const thread = await emailIngestService.getEmailThread(req.host_id, req.params.id, { order, mcp: true, page: Number(page), limit: Number(limit), reuseSnapshot: req.query.thread_snapshot === 'true' });
		return res.json({ thread: { ...thread, emails: thread.emails.map(compactMetadata) } });
	}
	const thread = await emailIngestService.getEmailThread(req.host_id, req.params.id, { order });
	res.json({ thread: thread.map(decorateEmailForClient) });
});

router.put('/emails/:id', async (req, res) => {
	const email = await emailIngestService.updateEmail(req.host_id, req.params.id, req.body, { ...auditCtx(req), returnRealtimePayload: true });
	if (!email) return res.status(404).json({ error: 'Email not found' });
	res.json({ email });
});

router.post('/emails/search', async (req, res) => {
	if (req.authMethod === 'mcp-bridge' && !hasRequiredScopes(req.oauthScopes, ['mcp:email'])) return res.status(403).json({ error: 'Insufficient OAuth scope', code: 'insufficient_scope' });
	if (req.body.options?.mcp === true) return res.json({ results: await searchMcp(req.host_id, req.body, { signal: responseSignal(res), type: 'emails' }) });
	const results = await emailIngestService.searchEmails(req.host_id, req.body.query, req.body.options);
	res.json({ results });
});

// ---- URLs ----

router.get('/urls', async (req, res) => {
	const urls = await urlService.listUrls(req.host_id, req.query.project, {
		page: parseInt(req.query.page, 10) || 1,
		limit: parseInt(req.query.limit, 10) || 50,
		offset: req.query.offset,
		mcp: req.query.mcp === 'true',
	});
	res.json({ urls: req.query.mcp === 'true' ? urls.map(compactMetadata) : urls });
});

function urlWriteResult(req, url) {
	if (req.query?.mcp !== 'true') return req.method === 'PUT' ? url : urlService.attachScreenshotUrl(url);
	const { _id, title, project, tags, crawl_enabled, is_indexed, updatedAt, sync_warning } = url;
	return compactMetadata({ _id, url: url.url, title, project, tags, crawl_enabled, is_indexed, updatedAt, sync_warning });
}

router.post('/urls', async (req, res) => {
	const url = await urlService.saveUrl(req.userId, req.host_id, req.body, auditCtx(req));
	const wasDuplicate = !!url.$locals?.wasDuplicate;

	if (!wasDuplicate && url.crawl_enabled) {
		crawlSite(url).catch((err) => log.error({ err }, 'Background crawl error'));
	}

	res.status(wasDuplicate ? 200 : 201).json({ url: urlWriteResult(req, url), duplicate: wasDuplicate });
});

router.get('/urls/:id', async (req, res) => {
	const { mcp, range } = readOptions(req.query);
	const url = await urlService.getUrl(req.host_id, req.params.id, { mcp, range });
	if (!url) return res.status(404).json({ error: 'URL not found' });
	if (!range) return res.json({ url });
	const window = textRange(url, range);
	res.json({ url: req.query.full_metadata === 'true' ? window : compactMetadata(window) });
});

router.get('/urls/:id/pages', async (req, res) => {
	const url = await urlService.getUrl(req.host_id, req.params.id);
	if (!url) return res.status(404).json({ error: 'URL not found' });

	const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
	const perPage = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);

	try {
		const results = await listIndexedPages(req.host_id, req.params.id, {
			page,
			perPage,
		});

		const pages = (results.hits || []).map((hit) => ({
			id: hit.document.source_id || hit.document.id,
			url: hit.document.url,
			title: hit.document.title,
			crawled_at: hit.document.crawled_at,
		}));

		res.json({
			pages,
			count: results.found || 0,
			page,
			per_page: perPage,
		});
	} catch (err) {
		if (err?.httpStatus === 404) {
			return res.json({ pages: [], count: 0, page, per_page: perPage });
		}
		log.error({ err }, 'URL pages fetch error');
		res.status(500).json({ error: 'Failed to load crawled pages' });
	}
});

function validMcpLimit(value, max) {
	return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number(value) <= max;
}

function readOptions(query = {}) {
	const mcp = query.mcp === 'true';
	if (!mcp || (query.offset === undefined && query.limit === undefined)) return { mcp, range: null };
	const range = parseTextRange(query.offset, query.limit);
	if (!range) throw Object.assign(new Error('Use offset >= 0 and limit from 1 to 20000.'), { status: 400 });
	return { mcp, range };
}

function parseTextRange(offset = '0', limit = '4000') {
	if (![offset, limit].every((value) => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) || Number(limit) < 1 || Number(limit) > 20000) return null;
	return { offset: Number(offset), limit: Number(limit) };
}

function validateTextRange(req, res, next) {
	req.textRange = parseTextRange(req.query?.offset, req.query?.limit);
	if (!req.textRange) return res.status(400).json({ error: 'Use offset >= 0 and limit from 1 to 20000.' });
	next();
}

function emailWindow(value, range) {
	const { text_content: text, ...pagination } = textRange(value, range);
	return { text, ...pagination };
}

function textRange(record, { offset, limit }) {
	if (Number.isInteger(record.total_chars)) {
		const has_more = offset + limit < record.total_chars;
		return { ...record, offset, has_more, next_offset: has_more ? offset + limit : null };
	}
	const text = record.text_content || '';
	let total = 0;
	let start = text.length;
	let end = text.length;
	for (let i = 0; i < text.length; total++) {
		if (total === offset) start = i;
		if (total === offset + limit) end = i;
		i += text.codePointAt(i) > 0xffff ? 2 : 1;
	}
	const has_more = offset + limit < total;
	return { ...record, text_content: text.slice(start, end), offset, total_chars: total, has_more, next_offset: has_more ? offset + limit : null };
}

router.get('/vault-files/:id', requireOAuthScopes('mcp:read'), validateTextRange, async (req, res) => {
	if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ error: 'Invalid vault file ID' });
	const file = await ObsidianFile.findOne({ _id: req.params.id, host_id: req.host_id, kind: { $ne: 'markdown' }, projection_detached: { $ne: true }, in_trash: false }).select({
		project: 1, path: 1, kind: 1, modified_at: 1, extraction_status: 1,
		...textWindowProjection('$text_content', req.textRange),
	}).lean();
	if (!file) return res.status(404).json({ error: 'Vault file not found' });
	const { _id, project, ...fields } = file;
	res.json({ file: textRange({ id: _id, project_id: project, ...fields }, req.textRange) });
});

router.get('/urls/:id/pages/:pageId', requireOAuthScopes('mcp:read'), validateTextRange, async (req, res) => {
	const mcp = req.query?.mcp === 'true';
	const url = mcp ? await Url.exists({ _id: req.params.id, host_id: req.host_id, in_trash: { $ne: true } }) : await urlService.getUrl(req.host_id, req.params.id);
	if (!url) return res.status(404).json({ error: 'URL not found' });

	try {
		const page = mcp ? await getIndexedPage(req.host_id, req.params.id, req.params.pageId, { range: req.textRange }) : await getIndexedPage(req.host_id, req.params.id, req.params.pageId);
		if (!page) return res.status(404).json({ error: 'Crawled page not found' });
		res.json({ page: mcp ? textRange({ ...page, parent_url_id: req.params.id }, req.textRange) : page });
	} catch (err) {
		log.error({ err }, 'Crawled page text fetch error');
		res.status(500).json({ error: 'Failed to load indexed page text' });
	}
});

async function removeUrlPages(hostId, urlId) {
	const result = await removeDocumentsByFilter(hostId, 'pages', `parent_url_id:=${urlId}`);
	return typeof result?.num_deleted === 'number' ? result.num_deleted : 0;
}

router.post('/urls/:id/resync', async (req, res) => {
	const url = await urlService.getUrl(req.host_id, req.params.id);
	if (!url) return res.status(404).json({ error: 'URL not found' });
	if (!url.crawl_enabled) return res.status(400).json({ error: 'Crawling is not enabled for this URL' });

	crawlSite(url, { resetFailed: true }).catch((err) => log.error({ err }, 'Manual URL resync error'));
	res.json({ message: 'URL crawl resync started', deleted_pages: 0 });
});

router.delete('/urls/:id/pages', async (req, res) => {
	const url = await urlService.getUrl(req.host_id, req.params.id);
	if (!url) return res.status(404).json({ error: 'URL not found' });

	try {
		const deleted = await removeUrlPages(req.host_id, req.params.id);
		res.json({ message: `${deleted} crawled page${deleted === 1 ? '' : 's'} deleted`, deleted });
	} catch (err) {
		log.error({ err }, 'Delete URL pages error');
		res.status(500).json({ error: 'Failed to delete crawled pages' });
	}
});

const updateSavedUrl = (guarded) => async (req, res) => {
	const version = req.body.expected_updated_at;
	if ((guarded || version !== undefined) && !RECORD_VERSION.safeParse(version).success) return res.status(400).json({ error: 'Use the updated_at timestamp from a read.' });
	const updated = await urlService.updateUrl(req.host_id, req.params.id, req.body, { ...auditCtx(req), expected_updated_at: version });
	if (!updated && version) return res.status(409).json({ code: 'stale_record', error: 'Record changed. Read it again before editing.' });
	if (!updated) return res.status(404).json({ error: 'URL not found' });

	const { crawlChanged, ...url } = updated;
	if (crawlChanged && url.crawl_enabled) {
		crawlSite(url).catch((err) => log.error({ err }, 'Background crawl error'));
	}

	if (crawlChanged && !url.crawl_enabled) {
		try {
			const deletedPages = await cleanupDisabledPages(url);
			return res.json({ url: urlWriteResult(req, url), deleted_pages: deletedPages });
		} catch (err) {
			log.error({ err }, 'Disable URL crawl cleanup error');
			return res.json({ url: { ...urlWriteResult(req, url), cleanup_pending: true, cleanup_warning: 'URL saved. Removing crawled pages will retry during indexing.' } });
		}
	}

	res.json({ url: urlWriteResult(req, url) });
};

router.put('/urls/:id', updateSavedUrl(false));
// An older server must reject a guarded write instead of ignoring the precondition.
router.put('/urls/:id/guarded', updateSavedUrl(true));

for (const [path, label, remove] of [
	['/notes/:id', 'Note', noteService.deleteNote],
	['/memories/:id', 'Memory', memoryService.deleteMemory],
	['/emails/:id', 'Email', emailIngestService.deleteEmail],
	['/urls/:id', 'URL', urlService.deleteUrl],
]) {
	const removeRecord = (guarded) => async (req, res) => {
		if (label === 'Memory' && isDecisionRef(req.params.id)) return res.status(409).json({ error: 'Use the decision lifecycle endpoints.', code: 'decision_lifecycle_required' });
		const version = req.query?.expected_updated_at;
		if ((guarded || version !== undefined) && !RECORD_VERSION.safeParse(version).success) return res.status(400).json({ error: 'Use the updated_at timestamp from a read.' });
		const record = await remove(req.host_id, req.params.id, { ...auditCtx(req), compact: true, expected_updated_at: version });
		if (!record && version) return res.status(409).json({ code: 'stale_record', error: 'Record changed. Read it again before deleting.' });
		if (!record) return res.status(404).json({ error: label + ' not found' });
		res.json({ message: label + ' deleted', ...(record.sync_warning ? { sync_warning: record.sync_warning } : {}) });
	};
	router.delete(path, removeRecord(false));
	router.delete(path + '/guarded', removeRecord(true));
}

router.post('/urls/search', async (req, res) => {
	if (req.body.options?.mcp === true) return res.json({ results: await searchMcp(req.host_id, req.body, { signal: responseSignal(res), type: 'urls' }) });
	const filters = SearchFilters.parse(req.body);
	if (filters.tags.length || filters.types || req.body.page) {
		const data = await new SearchResults(req.host_id).list({ ...filters, page: req.body.page, per_page: req.body.options?.perPage }, ['urls']);
		return res.json({ results: data.results.urls || { found: 0, page: data.page, hits: [] } });
	}
	const options = { ...req.body.options };
	if (filters.project_id) options.filter_by = SearchFilters.typesense(filters);
	const results = await urlService.searchUrls(req.host_id, req.body.query, options);
	res.json({ results });
});

// ---- Batch Operations ----

const BATCH_MODELS = { notes: Note, memories: Memory, urls: Url, emails: Email };
const BATCH_TYPES = Object.keys(BATCH_MODELS);

function batchFilter(host_id, project, selectedAt) {
	if (project !== undefined && (typeof project !== 'string' || !mongoose.isObjectIdOrHexString(project))) throw Object.assign(new Error('Invalid source project'), { status: 400 });
	return { host_id, in_trash: { $ne: true }, createdAt: { $lt: selectedAt }, updatedAt: { $lt: selectedAt }, ...(project ? { project } : {}) };
}

function batchToken(hostId, type, project, selectedAt, count) {
	return crypto.createHmac('sha256', config.sessionSecret).update(JSON.stringify(['batch', String(hostId), type, project, selectedAt, count])).digest('hex');
}

function deleteCursor(token, after, ceiling, remaining) {
	const payload = `${after}.${ceiling}.${remaining}`;
	const signature = crypto.createHmac('sha256', config.sessionSecret).update(`delete:${token}:${payload}`).digest('hex');
	return `${payload}.${signature}`;
}

export async function* resolveBatchIds(host_id, type, body, requireVersions = false, paging) {
	const invalid = (message) => Object.assign(new Error(message), { status: 400 });
	if (body.all !== undefined && typeof body.all !== 'boolean') throw invalid('all must be a boolean');
	if (body.all !== true) {
		if (!Array.isArray(body.ids) || !body.ids.length || body.ids.some((id) => typeof id !== 'string' || !id.trim())) throw invalid('Select at least one ID');
		if (body.filterProject !== undefined || body.selection_token !== undefined || body.selected_at !== undefined || body.count !== undefined) throw invalid('Explicit IDs cannot include select-all fields');
		const ids = [...new Set(body.ids)];
		const versions = body.expected_updated_at;
		if ((requireVersions || versions !== undefined) && (!versions || typeof versions !== 'object' || Array.isArray(versions) || ids.some((id) => !Object.hasOwn(versions, id) || !RECORD_VERSION.safeParse(versions[id]).success))) throw invalid('Provide expected_updated_at for every selected ID');
		for (let offset = 0; offset < ids.length; offset += 100) yield ids.slice(offset, offset + 100).map((id) => ({ id, version: versions?.[id] }));
		return;
	}
	if (body.ids !== undefined || body.expected_updated_at !== undefined) throw invalid('Select all cannot include explicit IDs or versions');
	const { filterProject, selected_at, count, selection_token } = body;
	if (!RECORD_VERSION.safeParse(selected_at).success || !Number.isSafeInteger(count) || count < 1 || typeof selection_token !== 'string' || !/^[a-f0-9]{64}$/.test(selection_token)) throw invalid('Review the batch count before selecting all');
	const query = batchFilter(host_id, filterProject, new Date(selected_at));
	const signature = batchToken(host_id, type, filterProject, selected_at, count);
	if (!crypto.timingSafeEqual(Buffer.from(selection_token), Buffer.from(signature))) throw invalid('Invalid batch selection. Select the items again.');
	const Model = BATCH_MODELS[type];
	let after, ceiling;
	if (paging && body.cursor !== undefined) {
		const cursor = typeof body.cursor === 'string' && /^([a-f0-9]{24})\.([a-f0-9]{24})\.([1-9]\d{0,15})\.[a-f0-9]{64}$/.exec(body.cursor);
		if (!cursor || !crypto.timingSafeEqual(Buffer.from(body.cursor), Buffer.from(deleteCursor(signature, cursor[1], cursor[2], cursor[3])))) throw invalid('Invalid delete cursor. Select the items again.');
		after = cursor[1];
		ceiling = cursor[2];
		paging.remaining = Number(cursor[3]);
	} else {
		if (await Model.countDocuments(query) !== count) throw Object.assign(new Error('The selected items changed. Review the selection again.'), { status: 409 });
		ceiling = (await Model.findOne(query).select('_id').sort({ _id: -1 }).lean())?._id;
		if (!ceiling) return;
	}
	for (;;) {
		const limit = paging ? Math.min(25, paging.remaining) : 100;
		const docs = await Model.find({ ...query, _id: { $lte: ceiling, ...(after ? { $gt: after } : {}) } }).select('_id updatedAt').sort({ _id: 1 }).limit(limit).lean();
		if (!docs.length) return;
		yield docs.map((doc) => ({ id: String(doc._id), version: doc.updatedAt.toISOString() }));
		after = docs.at(-1)._id;
		if (paging) {
			paging.remaining -= docs.length;
			if (paging.remaining && docs.length === limit && String(after) !== String(ceiling)) paging.next_cursor = deleteCursor(signature, after, ceiling, paging.remaining);
			return;
		}
	}
}

export async function processBatch(hostId, type, body, operation, requireVersions = false, action) {
	const emailDelete = type === 'emails' && action === 'delete';
	const paged = emailDelete && body.all === true && body.paged === true;
	if (!paged && (body.paged !== undefined || body.cursor !== undefined)) throw Object.assign(new Error('Pagination requires a select-all email deletion'), { status: 400 });
	const paging = paged ? { remaining: body.count, next_cursor: null } : null;
	// Email delete transactions update the same tenant revision and can remove shared thread links.
	const concurrency = emailDelete ? 1 : 5;
	const visible = body.visible_ids === undefined ? null : new Set(Array.isArray(body.visible_ids) ? body.visible_ids.map(String) : []);
	if (body.visible_ids !== undefined && (!Array.isArray(body.visible_ids) || visible.size > 1000)) throw Object.assign(new Error('visible_ids must contain at most 1000 unique IDs'), { status: 400 });
	let pages = resolveBatchIds(hostId, type, body, requireVersions, paging);
	if (!visible) {
		const selected = [];
		for await (const page of pages) {
			selected.push(...page);
			if (selected.length > 1000) throw Object.assign(new Error('Batch limit is 1000 items; use pagination or visible_ids for a bounded select-all response'), { status: 400 });
		}
		pages = [selected];
	}
	const outcomes = [];
	const failed = [];
	const hiddenFailures = [];
	const warnings = [];
	let success_count = 0;
	let failed_count = 0;
	let warning_count = 0;
	for await (const page of pages) {
		for (let offset = 0; offset < page.length; offset += concurrency) {
			await Promise.all(page.slice(offset, offset + concurrency).map(async ({ id, version }) => {
				try {
					const item = await operation(id, version);
					if (!item) throw new Error('Item not found or changed');
					if (item.sync_warning) { warning_count++; if (warnings.length < 1000) warnings.push({ id, message: item.sync_warning }); }
					if (!visible || visible.has(id)) {
						const decorated = type === 'urls' ? urlService.attachScreenshotUrl(item) : attachItemHtml({ notes: 'note', memories: 'memory', emails: 'email' }[type], item);
						outcomes.push({ id, item: decorated });
					}
					success_count++;
				} catch (err) {
					failed_count++;
					const failures = !visible || visible.has(id) ? failed : hiddenFailures;
					if (failures.length < 1000) failures.push({ id, error: err.message || 'Item failed', ...(version ? { expected_updated_at: version } : {}) });
				}
			}));
		}
	}
	failed.push(...hiddenFailures.slice(0, 1000 - failed.length));
	// Records that changed during keyset pagination no longer match the reviewed selection.
	if (paging) {
		if (!paging.next_cursor) failed_count += paging.remaining;
	} else if (body.all === true) failed_count = Math.max(failed_count, body.count - success_count);
	return { ...(paging && { next_cursor: paging.next_cursor }), outcomes, failed, success_ids: outcomes.map(({ id }) => id), success_count, failed_count, failures_truncated: failed_count > failed.length, warnings, warning_count };
}

export async function copyBatchItem(type, userId, hostId, id, project, ctx) {
	const source = await BATCH_MODELS[type].findOne({ _id: id, host_id: hostId, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) }).lean();
	if (!source) return null;
	if (type === 'notes') return noteService.createNote(userId, hostId, { title: source.title, content: source.content, text_content: source.text_content, tags: source.tags, project }, ctx);
	if (type === 'memories') return memoryService.storeMemory(userId, hostId, { title: source.title, content: source.content, tags: source.tags, project }, ctx);
	if (type === 'urls') return urlService.copyUrl(userId, hostId, source, project, ctx);
	return emailIngestService.ingestEmail(userId, hostId, { project, mailbox: source.mailbox, labels: source.labels, parsed_email: { subject: source.subject, from: source.from, to: source.to, cc: source.cc, bcc: source.bcc, text_content: source.text_content, html_content: source.html_content, attachment_text_content: source.attachment_text_content } }, ctx);
}

router.get('/batch/count', async (req, res) => {
	try {
		const { type, project } = req.query;
		if (!type || !BATCH_TYPES.includes(type)) return res.status(400).json({ error: 'valid type required' });
		if (type === 'emails' && !getEmailFeatureAccess(req)) {
			return res.status(403).json({ error: 'Email access required' });
		}
		const selectedAt = new Date();
		const count = await BATCH_MODELS[type].countDocuments(batchFilter(req.host_id, project, selectedAt));
		res.set('Cache-Control', 'no-store').json({ count, selected_at: selectedAt.toISOString(), selection_token: batchToken(req.host_id, type, project, selectedAt, count) });
	} catch (err) {
		log.error({ err }, 'Batch count error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to get count' });
	}
});

router.post('/batch/delete', async (req, res) => {
	try {
		const { type } = req.body;
		if (!type || !BATCH_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid type' });
		if (type === 'emails' && !getEmailFeatureAccess(req)) {
			return res.status(403).json({ error: 'Email access required' });
		}

		const deleteFn = { notes: noteService.deleteNote, memories: memoryService.deleteMemory, urls: urlService.deleteUrl, emails: emailIngestService.deleteEmail }[type];
		const result = await processBatch(req.host_id, type, req.body, (id, version) => deleteFn(req.host_id, id, { ...auditCtx(req), expected_updated_at: version }), true, 'delete');
		for (const outcome of result.outcomes) outcome.event = `${{ notes: 'note', memories: 'memory', urls: 'url', emails: 'email' }[type]}:deleted`;
		const deleted = result.success_count;
		res.json({ message: `${deleted} items deleted`, deleted, ...result, deleted_ids: result.success_ids });
	} catch (err) {
		log.error({ err }, 'Batch delete error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Batch delete failed' });
	}
});

router.post('/batch/move', async (req, res) => {
	try {
		const { type, project } = req.body;
		if (!type || !BATCH_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid type' });
		if (type === 'emails' && !getEmailFeatureAccess(req)) {
			return res.status(403).json({ error: 'Email access required' });
		}
		if (!project) return res.status(400).json({ error: 'project required' });

		await projectService.requireActiveProject(req.host_id, project);
		const updateFn = { notes: noteService.updateNote, memories: memoryService.updateMemory, urls: urlService.updateUrl, emails: emailIngestService.updateEmail }[type];
		const result = await processBatch(req.host_id, type, req.body, (id, version) => updateFn(req.host_id, id, { project }, { ...auditCtx(req), expected_updated_at: version, expected_project: req.body.filterProject }), true);
		for (const outcome of result.outcomes) outcome.event = `${{ notes: 'note', memories: 'memory', urls: 'url', emails: 'email' }[type]}:updated`;
		const moved = result.success_count;
		if (moved) emitToTenant(req.host_id, 'counts:refresh');
		res.json({ message: `${moved} items moved`, moved, ...result, ...(type === 'urls' ? { urls: result.outcomes.map(({ item }) => urlService.attachScreenshotUrl(item)) } : {}) });
	} catch (err) {
		log.error({ err }, 'Batch move error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Batch move failed' });
	}
});

router.post('/batch/copy', async (req, res) => {
	try {
		const { type, project } = req.body;
		if (!type || !BATCH_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid type' });
		if (type === 'emails' && !getEmailFeatureAccess(req)) {
			return res.status(403).json({ error: 'Email access required' });
		}
		if (!project) return res.status(400).json({ error: 'project required' });

		await projectService.requireActiveProject(req.host_id, project);
		const result = await processBatch(req.host_id, type, req.body, (id, version) => copyBatchItem(type, req.userId, req.host_id, id, project, { ...auditCtx(req), expected_updated_at: version }));
		for (const outcome of result.outcomes) outcome.event = `${{ notes: 'note', memories: 'memory', urls: 'url', emails: 'email' }[type]}:created`;
		const copied = result.success_count;
		if (copied) emitToTenant(req.host_id, 'counts:refresh');
		res.json({ message: `${copied} items copied`, copied, ...result, ...(type === 'urls' ? { urls: result.outcomes.map(({ item }) => urlService.attachScreenshotUrl(item)) } : {}) });
	} catch (err) {
		log.error({ err }, 'Batch copy error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Batch copy failed' });
	}
});

// ---- Cross-collection search (for link picker) ----

router.post('/search/all', async (req, res) => {
	try {
		const query = req.body.query;
		if (!query) return res.status(400).json({ error: 'query required' });
		const emailEnabled = getEmailFeatureAccess(req);

		// One batched multiSearch across collections instead of N serial calls.
		const merged = await searchKnowledge(req.host_id, query, { perPage: 5, includeEmails: emailEnabled, includeDecisions: false });
		const linkTypes = emailEnabled ? ['notes', 'memory', 'urls', 'emails'] : ['notes', 'memory', 'urls'];

		const results = [];
		for (const type of linkTypes) {
			for (const hit of (merged[type]?.hits || [])) {
				results.push({ ...hit.document, _type: type });
			}
		}
		const projectNames = await projectService.getProjectNames(req.host_id, results.map((result) => result.project_id));
		for (const result of results) result.project_name = projectNames.get(String(result.project_id || '')) || '';

		res.json({ results });
	} catch (err) {
		log.error({ err }, 'Search all error');
		res.status(500).json({ error: 'Search failed' });
	}
});

// ---- Resolve IDs to titles (for link picker) ----

router.post('/resolve', async (req, res) => {
	const ids = req.body.ids;
	if (!ids?.length) return res.json({ items: [] });
	const emailEnabled = getEmailFeatureAccess(req);

	const [notes, memories, urls, emails] = await Promise.all([
		Note.find({ _id: { $in: ids }, host_id: req.host_id }, 'title').lean(),
		Memory.find({ _id: { $in: ids }, host_id: req.host_id }, 'title').lean(),
		Url.find({ _id: { $in: ids }, host_id: req.host_id }, 'title url').lean(),
		emailEnabled ? Email.find({ _id: { $in: ids }, host_id: req.host_id }, 'subject').lean() : Promise.resolve([]),
	]);

	const items = [];
	for (const n of notes) items.push({ id: n._id.toString(), title: n.title, _type: 'notes' });
	for (const m of memories) items.push({ id: m._id.toString(), title: m.title, _type: 'memory' });
	for (const u of urls) items.push({ id: u._id.toString(), title: u.title || u.url, _type: 'urls' });
	for (const e of emails) items.push({ id: e._id.toString(), title: e.subject || '(No subject)', _type: 'emails' });

	res.json({ items });
});

// ---- Graph Links ----

router.post('/links', async (req, res) => {
	try {
		const { source_id, source_type, target_id, target_type, label } = req.body;
		if (!source_id || !source_type || !target_id || !target_type) {
			return res.status(400).json({ error: 'source_id, source_type, target_id, target_type required' });
		}
		const link = await graphService.createLink(req.userId, req.host_id, { source_id, source_type, target_id, target_type, label }, auditCtx(req));
		res.status(201).json({ link });
	} catch (err) {
		if (err.code === 11000) return res.status(409).json({ error: 'Link already exists' });
		log.error({ err }, 'Create link error');
		res.status(400).json({ error: err.message });
	}
});

router.delete('/links/:id', async (req, res) => {
	const link = await graphService.deleteLink(req.host_id, req.params.id, auditCtx(req));
	if (!link) return res.status(404).json({ error: 'Link not found' });
	res.json({ message: 'Link deleted' });
});

router.get('/links/:itemId', async (req, res) => {
	if (req.query.mcp === 'true') {
		const { page = '1', limit = String(graphService.DEFAULT_LINK_LIMIT) } = req.query;
		if (!validMcpLimit(limit, graphService.MAX_LINK_LIMIT) || !validMcpLimit(page, Math.floor(Number.MAX_SAFE_INTEGER / Number(limit)))) return res.status(400).json({ error: 'Use a positive page and a limit from 1 to 100.' });
		const data = await graphService.getLinksForItem(req.host_id, req.params.itemId, { page: Number(page), limit: Number(limit) });
		return res.json({ ...data, links: data.links.map(compactMetadata) });
	}
	const links = await graphService.getLinksForItem(req.host_id, req.params.itemId);
	res.json({ links });
});

router.get('/connections/:itemId', async (req, res) => {
	if (isDecisionRef(req.params.itemId)) return res.json({ links: [], tag_connections: [] });
	const data = await graphService.getConnectionsForItem(req.host_id, req.params.itemId);
	res.json(data);
});

router.get('/graph', async (req, res) => {
	try {
		const { project_id: projectId, semantic_threshold: threshold } = req.query;
		if (projectId !== undefined && (typeof projectId !== 'string' || !/^[a-f0-9]{24}$/i.test(projectId))) return res.status(400).json({ error: 'Invalid project ID' });
		const semanticThreshold = threshold === undefined ? 0.7 : Number(threshold);
		if (threshold !== undefined && (typeof threshold !== 'string' || !threshold.trim() || !Number.isFinite(semanticThreshold) || semanticThreshold < 0 || semanticThreshold > 1)) return res.status(400).json({ error: 'semantic_threshold must be between 0 and 1' });
		const mcp = req.query.mcp === 'true';
		const { node_limit = '100', edge_limit = '200' } = req.query;
		if (mcp && (!validMcpLimit(node_limit, 100) || !validMcpLimit(edge_limit, 200))) return res.status(400).json({ error: 'Use node_limit from 1 to 100 and edge_limit from 1 to 200.' });
		const data = await graphService.getGraphData(req.host_id, {
			...(mcp ? { mcp, node_limit: Number(node_limit), edge_limit: Number(edge_limit) } : {}),
			projectId: projectId?.toLowerCase(),
			includeTags: req.query.include_tags !== 'false',
			includeSemantic: req.query.include_semantic === 'true',
			semanticThreshold,
		});
		res.json(mcp ? { ...data, nodes: data.nodes.map(compactMetadata), edges: data.edges.map(compactMetadata) } : data);
	} catch (err) {
		log.error({ err }, 'Graph data error');
		res.status(500).json({ error: 'Failed to load graph data' });
	}
});

// ---- Project Counts ----

router.get('/counts', async (req, res) => {
	res.setHeader('Cache-Control', 'no-store');
	try {
		const counts = await getProjectCounts(req.host_id, { includeEmails: getEmailFeatureAccess(req) });
		res.json(counts);
	} catch (err) {
		log.error({ err }, 'Counts error');
		res.status(500).json({ error: 'Unable to refresh project counts. Please retry.' });
	}
});

// ---- Typesense Reindex ----

router.get('/reindex/status', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const status = await getReindexStatus(req.host_id, { Note, Memory, Url, Email, ObsidianFile });
		res.json(status);
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'Reindex status error');
		res.status(500).json({ error: 'Failed to load reindex status' });
	}
});

router.post('/reindex', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const results = await reindexHost(req.host_id, { Note, Memory, Url, Email, ObsidianFile });
		const totalQueued = Object.values(results).reduce((sum, entry) => sum + (entry.queued || 0), 0);
		const message = totalQueued > 0
			? `Reindexing is queued for ${totalQueued} item${totalQueued === 1 ? '' : 's'}.`
			: 'Search index is already up to date.';
		const status = await getReindexStatus(req.host_id, { Note, Memory, Url, Email, ObsidianFile });
		const payload = {
			...status,
			status: totalQueued > 0 ? status.status : 'complete',
			total_queued: totalQueued,
			indexed: totalQueued > 0 ? status.indexed : 0,
			remaining: totalQueued > 0 ? status.remaining : 0,
			results,
			message,
		};

		emitToTenant(req.host_id, 'reindex:status', payload);

		res.json(payload);
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'Reindex error');
		res.status(500).json({ error: 'Reindex failed: ' + err.message });
	}
});

// ---- BYO AI Settings ----

router.get('/settings/byo-ai', requireRestrictedSettingsAccess, requireByoAiAccess, async (req, res) => {
	try {
		const settings = await byoAiService.getByoAiSettings(req.host_id);
		res.json({ settings });
	} catch (err) {
		log.error({ err }, 'BYO AI settings read error');
		res.status(500).json({ error: 'Failed to load BYO AI settings' });
	}
});

router.post('/settings/byo-ai/verify', requireRestrictedSettingsAccess, requireByoAiAccess, async (req, res) => {
	try {
		const provider = req.body?.provider;
		// Verify the typed key if provided, otherwise the one already saved.
		let key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
		if (!key) key = await byoAiService.getStoredProviderKey(req.host_id, provider);
		const result = await byoAiService.verifyProviderKey(provider, key);
		res.json(result);
	} catch (err) {
		log.error({ err }, 'BYO AI key verify error');
		res.status(400).json({ valid: false, error: 'Verification failed' });
	}
});

router.put('/settings/byo-ai', requireRestrictedSettingsAccess, requireByoAiAccess, async (req, res) => {
	try {
		const settings = await byoAiService.updateByoAiSettings(req.host_id, req.body || {});
		res.json({ settings });
	} catch (err) {
		log.error({ err }, 'BYO AI settings update error');
		res.status(400).json({ error: err.message || 'Failed to update BYO AI settings' });
	}
});

// ---- White-label Settings ----

router.get('/settings/white-label', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const settings = await whiteLabelService.getSettings(req.host_id, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'White-label settings read error');
		sendWhiteLabelError(res, err, 'Failed to load white-label settings');
	}
});

router.put('/settings/white-label', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const settings = await whiteLabelService.updateSettings(req.host_id, req.body || {}, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'White-label settings update error');
		sendWhiteLabelError(res, err, 'Failed to update white-label settings');
	}
});

router.post('/settings/white-label/domain/verify', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const settings = await whiteLabelService.verifyDomain(req.host_id, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'White-label domain verify error');
		sendWhiteLabelError(res, err, 'Failed to verify custom domain');
	}
});

router.post('/settings/white-label/domain/refresh', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const settings = await whiteLabelService.refreshDomain(req.host_id, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'White-label domain refresh error');
		sendWhiteLabelError(res, err, 'Failed to refresh custom domain');
	}
});

router.post('/settings/white-label/assets/:kind', requireRestrictedSettingsAccess, async (req, res) => {
	let uploadedPath = '';
	try {
		const uploadDir = await whiteLabelService.ensureWhiteLabelTempDir();
		const form = formidable({
			uploadDir,
			keepExtensions: true,
			maxFileSize: whiteLabelService.MAX_ASSET_FILE_SIZE,
			allowEmptyFiles: false,
			minFileSize: 1,
			multiples: false,
			filename: (name, ext) => `${crypto.randomUUID()}${ext}`,
		});

		const [, files] = await form.parse(req);
		const fileList = files.file ? (Array.isArray(files.file) ? files.file : [files.file]) : [];
		const file = fileList.find((entry) => entry?.filepath);
		if (!file) {
			return res.status(400).json({ error: 'No file uploaded', code: 'ASSET_REQUIRED' });
		}
		uploadedPath = file.filepath;

		const settings = await whiteLabelService.uploadAsset(req.host_id, req.params.kind, file, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id, kind: req.params.kind }, 'White-label asset upload error');
		sendWhiteLabelError(res, err, 'Failed to upload white-label asset');
	} finally {
		if (uploadedPath) fs.unlink(uploadedPath, () => {});
	}
});

router.delete('/settings/white-label/assets/:kind', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const settings = await whiteLabelService.deleteAsset(req.host_id, req.params.kind, {
			billingUser: req.billingUser,
			isHosted: req.isHosted,
		});
		res.json({ settings });
	} catch (err) {
		log.error({ err, host_id: req.host_id, kind: req.params.kind }, 'White-label asset delete error');
		sendWhiteLabelError(res, err, 'Failed to delete white-label asset');
	}
});

// ---- Search / Knowledge ----

router.post(['/search/results', '/search/selection', '/search/actions', '/search/item'], async (req, res) => {
	try {
		const search = new SearchResults(req.host_id, { includeEmails: getEmailFeatureAccess(req) });
		if (req.path === '/search/selection') return res.json({ items: await search.selection(req.body) });
		let payload;
		if (req.path === '/search/actions') payload = { outcomes: await search.apply(req.body, auditCtx(req)) };
		else if (req.path === '/search/item') payload = { outcomes: [await search.refresh(req.body)] };
		else {
			payload = await search.list(req.body);
			if (req.body.compact === true) delete payload.results;
		}
		const items = payload.items || payload.outcomes.filter((outcome) => outcome.item).map((outcome) => outcome.item);
		const names = await projectService.getProjectNames(req.host_id, items.map((item) => item.project_id));
		for (const item of items) item.project_name = names.get(item.project_id) || 'Deleted project';
		const view = path.join(path.dirname(fileURLToPath(import.meta.url)), '../views/ajax/search_rows.pug');
		if (payload.items) payload.html = renderFile(view, { items });
		else for (const outcome of payload.outcomes) if (outcome.item && !outcome.removed) outcome.html = renderFile(view, { items: [outcome.item] });
		res.json(payload);
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'Search results error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Search failed. Please retry.' });
	}
});

router.get('/search/tags', async (req, res) => {
	try {
		const filters = SearchFilters.parse({ project_id: req.query.project_id });
		const tags = await Promise.all([Note, Memory, Url].map((Model) => Model.distinct('tags', SearchFilters.mongo(req.host_id, filters))));
		res.json({ tags: [...new Set(tags.flat())].sort() });
	} catch (err) {
		res.status(err.status || 500).json({ error: 'Unable to load tags' });
	}
});

router.post('/search/quick', async (req, res) => {
	try {
		const query = String(req.body.query || '').trim();
		const filters = SearchFilters.parse(req.body);
		if (!query && !filters.tags.length && !filters.types) return res.status(400).json({ error: 'query required' });
		const emailEnabled = getEmailFeatureAccess(req);
		if (filters.tags.length || filters.types) {
			const data = await new SearchResults(req.host_id, { includeEmails: emailEnabled }).list({ ...filters, per_page: 6 });
			return res.json({ query, found: data.total, filters, results: data.items.slice(0, 12).map((item) => ({ ...item, label: item.type, subtitle: item.tags.join(', '), open_target: { kind: 'modal', type: item.type, id: item.id, project_id: item.project_id } })) });
		}
		const result = await quickSearchKnowledge(req.host_id, query, {
			projectId: req.body.project_id,
			includeEmails: emailEnabled,
			perPage: req.body.per_page,
			limit: req.body.limit,
		});
		res.json({ query, ...result });
	} catch (err) {
		log.error({ err, host_id: req.host_id }, 'Quick search error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Search failed' });
	}
});

async function sendMcpSearch(req, res, options) {
	const pagination = {};
	const results = await searchMcp(req.host_id, req.body, { signal: responseSignal(res), ...options, userId: req.userId, pagination });
	return res.json({ results, ...pagination, mcp_retrieval_version: MCP_RETRIEVAL_VERSION });
}

// A distinct endpoint keeps a mixed-version rollout from silently dropping filters.
router.post('/search/mcp', requireOAuthScopes('mcp:read'), async (req, res) => {
	const type = req.body.type;
	if (type !== undefined && !['notes', 'memory', 'urls', 'emails'].includes(type)) return res.status(400).json({ error: 'Invalid collection' });
	const filters = SearchFilters.parse(req.body, { strictTypes: true, endpointType: type });
	const includeEmails = (type === 'emails' || (!type && SearchFilters.includesType(filters, 'emails'))) && getEmailFeatureAccess(req);
	if (type === 'emails' && !includeEmails) return res.status(403).json({ error: 'Email access required' });
	return sendMcpSearch(req, res, { type, filters, includeEmails });
});

router.post('/search/knowledge', requireOAuthScopes('mcp:read'), async (req, res) => {
	const filters = SearchFilters.parse(req.body);
	const mcp = req.body.options?.mcp === true;
	const canSearchEmail = !mcp || SearchFilters.includesType(filters, 'emails');
	const emailEnabled = canSearchEmail && getEmailFeatureAccess(req);
	if (mcp) return sendMcpSearch(req, res, { filters, includeEmails: emailEnabled });
	if (filters.tags.length || filters.types || req.body.page) {
		const data = await new SearchResults(req.host_id, { includeEmails: emailEnabled }).list({ ...filters, page: req.body.page, per_page: req.body.per_page });
		return res.json({ results: data.results, total: data.total, page: data.page, pages: data.pages });
	}
	const results = await searchKnowledge(req.host_id, req.body.query, {
		...req.body.options,
		projectId: filters.project_id,
		perPage: req.body.per_page,
		includeEmails: emailEnabled,
	});
	res.json({ results });
});

// ---- AI Chat ----

// MCP chat proxies here and shares the workspace quota with web and mobile.
const aiDailyLimiter = createAiDailyLimiter();

function responseSignal(res) {
	const controller = new AbortController();
	if (res.destroyed) controller.abort();
	else res.once('close', () => controller.abort());
	return controller.signal;
}

router.post('/chat', aiDailyLimiter, async (req, res) => {
	const signal = responseSignal(res);
	try {
		const { query, conversation_id, project_id, context_results } = req.body;
		if (!query) return res.status(400).json({ error: 'query required' });
		const emailEnabled = getEmailFeatureAccess(req);

		const result = await processChat({
			signal,
			mcp: Boolean(req.headers['x-mcp-client']),
			hostId: req.host_id,
			userId: req.userId,
			query,
			conversationId: conversation_id,
			projectId: project_id,
			contextResults: context_results,
			includeEmails: emailEnabled,
			ctx: auditCtx(req),
		});

		const conversationReset = !!conversation_id
			&& !!result.conversationId
			&& result.conversationId !== conversation_id;

		res.json({
			answer: result.answer,
			...(req.headers['x-mcp-client'] ? { results: slimChatResults(result.results), mcp_retrieval_version: MCP_RETRIEVAL_VERSION } : { results: result.results }),
			search_filters: result.searchFilters,
			action: result.action,
			conversation_id: result.conversationId,
			conversation_reset: conversationReset,
			previous_conversation_id: conversationReset ? conversation_id : undefined,
			display_in: result.displayIn,
		});
	} catch (err) {
		if (signal.aborted) return;
		log.error({ err, host_id: req.host_id }, 'AI Chat error');
		res.status(err.status || 500).json({ error: err.status ? err.message : friendlyChatError(err) });
	}
});

router.post('/chat/stream', aiDailyLimiter, async (req, res) => {
	res.setHeader('Content-Type', 'text/event-stream');
	res.setHeader('Cache-Control', 'no-cache');
	res.setHeader('Connection', 'keep-alive');
	res.setHeader('X-Accel-Buffering', 'no');
	res.flushHeaders();

	const signal = responseSignal(res);

	function sendSSE(event, data) {
		if (signal.aborted) return;
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	}

	try {
		const { query, conversation_id, project_id, context_results } = req.body;
		if (!query) {
			sendSSE('error', { error: 'query required' });
			return res.end();
		}
		const emailEnabled = getEmailFeatureAccess(req);

		const { stream, answer, metadata } = await processChatStream({
			signal,
			webSearch: req.body.web_search === true,
			hostId: req.host_id,
			userId: req.userId,
			query,
			conversationId: conversation_id,
			projectId: project_id,
			contextResults: context_results,
			includeEmails: emailEnabled,
			ctx: auditCtx(req),
		});

		const conversationReset = !!conversation_id
			&& !!metadata.conversationId
			&& metadata.conversationId !== conversation_id;

		if (stream) {
			for await (const text of stream) {
				if (signal.aborted) break;
				sendSSE('token', { text });
			}
		} else if (answer) {
			sendSSE('token', { text: answer });
		}

		sendSSE('done', {
			conversation_id: metadata.conversationId,
			results: metadata.results,
			search_filters: metadata.searchFilters,
			action: metadata.action,
			display_in: metadata.displayIn,
			conversation_reset: conversationReset,
			previous_conversation_id: conversationReset ? conversation_id : undefined,
		});
	} catch (err) {
		if (signal.aborted) return;
		log.error({ err, host_id: req.host_id }, 'AI Chat stream error');
		sendSSE('error', { error: err.status ? err.message : friendlyChatError(err) });
	}

	res.end();
});

router.get('/chat/conversations', async (req, res) => {
	try {
		const conversations = await listConversations(req.host_id, req.userId, {
			limit: parseInt(req.query.limit, 10) || 10,
		});
		res.json({ conversations });
	} catch (err) {
		log.error({ err }, 'List conversations error');
		res.status(503).json({ error: 'Conversation history unavailable. Please try again.' });
	}
});

router.get('/chat/conversations/:id/messages', async (req, res) => {
	try {
		const page = Number(req.query.page ?? 1);
		if (!Number.isSafeInteger(page) || page < 1) return res.status(400).json({ error: 'Use a positive page number.' });
		res.json(await getConversationPage(req.host_id, req.userId, req.params.id, { page }));
	} catch (err) {
		if (err.code === 'invalid_conversation_id') return res.status(400).json({ error: err.message });
		log.error({ err }, 'Get conversation messages error');
		res.status(503).json({ error: 'Conversation unavailable. Please try again.' });
	}
});

router.delete('/chat/conversations/:id', async (req, res) => {
	try {
		const result = await deleteConversation(req.host_id, req.userId, req.params.id);
		if (!result) throw new Error('Missing conversation deletion acknowledgement');
		res.json({ message: 'Conversation deleted' });
	} catch (err) {
		if (err.code === 'invalid_conversation_id') return res.status(400).json({ error: err.message });
		log.error({ err }, 'Delete conversation error');
		res.status(500).json({ error: 'Delete conversation failed' });
	}
});

// Legacy endpoint — deprecated, use POST /chat instead
router.post('/chat/search', aiDailyLimiter, async (req, res) => {
	const { query, stream } = req.body;
	if (!query) return res.status(400).json({ error: 'query required' });
	const signal = responseSignal(res);
	try {
		const includeEmails = getEmailFeatureAccess(req);
		const answer = await aiChatSearch(req.host_id, query, { stream: Boolean(stream), includeEmails, signal });
		if (!stream) return res.json({ answer });

		res.setHeader('Content-Type', 'text/event-stream');
		res.setHeader('Cache-Control', 'no-cache');
		res.setHeader('X-Accel-Buffering', 'no');
		res.flushHeaders();
		for await (const text of parseStreamChunks(answer)) {
			if (signal.aborted) return;
			res.write(`data: ${JSON.stringify({ text })}\n\n`);
		}
		if (!signal.aborted) res.end('data: [DONE]\n\n');
	} catch (err) {
		if (signal.aborted) return;
		log.error({ err }, 'AI Chat (legacy) error');
		const error = friendlyChatError(err);
		if (res.headersSent) return res.end(`event: error\ndata: ${JSON.stringify({ error })}\n\n`);
		res.status(500).json({ error });
	}
});

// ---- Trash ----

router.get('/trash', async (req, res) => {
	try {
		const result = await trashService.listTrash(req.host_id, {
			type: req.query.type,
			page: parseInt(req.query.page, 10) || 1,
			limit: parseInt(req.query.limit, 10) || 50,
			offset: req.query.offset === undefined ? undefined : parseInt(req.query.offset, 10),
		});
		res.json(result);
	} catch (err) {
		log.error({ err }, 'List trash error');
		res.status(503).json({ error: 'Failed to list trash' });
	}
});

router.get('/trash/count', async (req, res) => {
	try {
		const count = await trashService.getTrashCount(req.host_id);
		res.json({ count });
	} catch (err) {
		log.error({ err }, 'Trash count error');
		res.status(503).json({ error: 'Failed to count trash' });
	}
});

router.post('/trash/restore', async (req, res) => {
	try {
		const { type, id } = req.body;
		if (!type || !id) return res.status(400).json({ error: 'type and id required' });

		const doc = await trashService.restoreItem(req.host_id, type, id);
		emitToTenant(req.host_id, 'counts:refresh');
		res.json({ message: 'Item restored', item: doc });
	} catch (err) {
		if (err?.code === 'TRASH_ITEM_NOT_FOUND') return res.status(404).json({ error: err.message, stale: true });
		log.error({ err }, 'Restore error');
		res.status(500).json({ error: 'Restore failed' });
	}
});

router.delete('/trash/:type/:id', async (req, res) => {
	try {
		const { type, id } = req.params;
		if (!['notes', 'memories', 'urls', 'emails'].includes(type)) return res.status(400).json({ error: 'Invalid type' });

		const result = await trashService.permanentDelete(req.host_id, type, id, req.query);
		res.json({ message: 'Item permanently deleted', deleted: result.deleted, already_missing: result.missing });
	} catch (err) {
		if (err.status === 400 || err.status === 409) return res.status(err.status).json({ error: err.message });
		log.error({ err }, 'Permanent delete error');
		res.status(500).json({ error: 'Delete failed' });
	}
});

router.post('/trash/batch/restore', async (req, res) => {
	try {
		const { items } = req.body;
		if (!items?.length) return res.status(400).json({ error: 'items required' });

		const restored = await trashService.batchRestore(req.host_id, items);
		const warning = restored.find(item => item.link_warning)?.link_warning;
		res.json({ message: `${restored.length} items restored`, restored: restored.length, ...(warning ? { link_warning: warning } : {}) });
	} catch (err) {
		log.error({ err }, 'Batch restore error');
		res.status(500).json({ error: 'Batch restore failed' });
	}
});

router.post('/trash/batch/delete', async (req, res) => {
	try {
		const results = await trashService.batchPermanentDelete(req.host_id, req.body?.items);
		const deleted = results.filter(item => item.deleted).length;
		res.json({ message: `${deleted} items permanently deleted`, deleted, already_missing: results.length - deleted });
	} catch (err) {
		if (err.status === 400 || err.status === 409) return res.status(err.status).json({ error: err.message });
		log.error({ err }, 'Batch permanent delete error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Batch delete failed' });
	}
});

router.delete('/trash', async (req, res) => {
	try {
		if (req.query.confirm !== 'true') return res.status(400).json({ error: 'confirm=true required' });

		const result = await trashService.emptyTrash(req.host_id);
		emitToTenant(req.host_id, 'counts:refresh');
		res.json({ message: `Trash emptied, ${result.deleted} items deleted`, deleted: result.deleted });
	} catch (err) {
		log.error({ err }, 'Empty trash error');
		res.status(500).json({ error: 'Empty trash failed' });
	}
});

// ---- Profile ----

router.get('/account/tenants', async (req, res) => {
	res.json({
		tenants: req.accessibleTenants || [],
		active_tenant_id: req.tenantId,
	});
});

router.post('/account/switch', async (req, res) => {
	try {
		const tenantId = typeof req.body.tenant_id === 'string' ? req.body.tenant_id : '';
		if (!tenantId) return res.status(400).json({ error: 'tenant_id is required' });

		const context = await initializeSessionTenant(req.session, req.userId, tenantId, null);
		if (!context?.activeTenant) return res.status(403).json({ error: 'You do not have access to that account' });

		res.json({
			active_tenant: context.activeTenant,
			tenants: context.accessibleTenants,
		});
	} catch (err) {
		log.error({ err }, 'Account switch error');
		res.status(500).json({ error: 'Failed to switch account' });
	}
});

router.get('/team/members', requireTeamManager, async (req, res) => {
	try {
		const [members, limit] = await Promise.all([teamService.listTeamMembers(req.host_id), reachedMemberLimit(req)]);
		res.json({ members, can_add_member: !limit });
	} catch (err) {
		log.error({ err }, 'List team members error');
		res.status(500).json({ error: 'Failed to list team members' });
	}
});

router.post('/team/members', requireTeamManager, requireUserQuota, async (req, res) => {
	try {
		const member = await teamService.createTeamMember(req.userId, req.host_id, req.body, auditCtx(req), { isHosted: req.isHosted });
		res.status(201).json({ member });
	} catch (err) {
		log.error({ err }, 'Create team member error');
		res.status(err.status || 400).json({ error: err.message || 'Failed to create team member', ...(err.code === 'ACCOUNT_LIMIT' ? { code: err.code, limit: err.limit } : {}) });
	}
});

router.patch('/team/members/:id', requireTeamManager, async (req, res) => {
	try {
		const role = typeof req.body.role === 'string' ? req.body.role : '';
		const member = await teamService.updateTeamMemberRole(
			req.host_id,
			req.params.id,
			{ userId: req.userId, role: req.memberRole },
			role,
			auditCtx(req),
		);
		res.json({
			member: {
				_id: member._id,
				role: member.role,
				user: member.user ? { _id: member.user._id, name: member.user.name, email: member.user.email } : null,
			},
		});
	} catch (err) {
		log.error({ err }, 'Update team member error');
		res.status(400).json({ error: err.message || 'Failed to update member' });
	}
});

router.delete('/team/members/:id', requireTeamManager, async (req, res) => {
	try {
		await teamService.removeTeamMember(req.host_id, req.params.id, { userId: req.userId, role: req.memberRole }, auditCtx(req));
		res.json({ message: 'Team member removed' });
	} catch (err) {
		log.error({ err }, 'Remove team member error');
		res.status(400).json({ error: err.message || 'Failed to remove member' });
	}
});

router.put('/profile', async (req, res) => {
	try {
		const body = req.body || {};
		if (Object.hasOwn(body, 'avatar_style') && !avatarStyleValues.includes(body.avatar_style)) return res.status(400).json({ error: 'Invalid avatar style' });
		const { name, email, timezone, time_format } = body;
		if (Object.hasOwn(body, 'name') && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Invalid name' });
		const hasTimezone = Object.hasOwn(body, 'timezone');
		const hasTimeFormat = Object.hasOwn(body, 'time_format');
		const timezoneValue = typeof timezone === 'string' ? timezone.trim() : '';
		if (hasTimezone && !isSupportedTimezone(timezoneValue)) return res.status(400).json({ error: 'Invalid timezone' });
		if (hasTimeFormat && !['12-hour', '24-hour'].includes(time_format)) return res.status(400).json({ error: 'Invalid time format' });

		const user = await queryForSave(User.findById(req.userId, '+pending_email_token'));
		if (!user) return res.status(404).json({ error: 'User not found' });

		const emailValue = typeof email === 'string' ? email.trim().toLowerCase() : '';
		if (Object.hasOwn(body, 'email') && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailValue) || emailValue.length > 254)) return res.status(400).json({ error: 'Invalid email address' });
		const emailChangePending = Boolean(emailValue && emailValue !== user.email);
		if (emailChangePending) await requestEmailChange(user, emailValue);
		if (name) user.name = name.trim();
		if (hasTimezone) {
			user.timezone = timezoneValue;
			user.timezone_configured = true;
		}
		if (hasTimeFormat) user.time_format = time_format;
		if (Object.hasOwn(body, 'avatar_style')) user.avatar_style = body.avatar_style;
		await user.save();

		res.json({ user: user.toSafe(), email_change_pending: emailChangePending });
	} catch (err) {
		log.error({ err }, 'Profile update error');
		res.status(err.status || 500).json({ error: err.status ? err.message : 'Profile update failed' });
	}
});

// ---- OAuth ----

router.get('/oauth/config', async (_req, res) => {
	res.json({ oauth: oauthService.buildOauthUiConfig() });
});

router.get('/oauth/consents', async (req, res) => {
	try {
		const consents = await oauthService.listConsents(req.userId, req.host_id);
		res.json({ consents });
	} catch (err) {
		log.error({ err }, 'List OAuth consents error');
		res.status(500).json({ error: 'Failed to list authorized apps' });
	}
});

router.delete('/oauth/consents/:id', async (req, res) => {
	try {
		await oauthService.revokeConsent(req.params.id, req.userId, req.host_id, auditCtx(req));
		res.json({ message: 'Authorized app revoked' });
	} catch (err) {
		log.error({ err }, 'Revoke OAuth consent error');
		res.status(400).json({ error: err.message || 'Failed to revoke authorized app' });
	}
});

router.get('/oauth/clients', async (req, res) => {
	try {
		const clients = await oauthService.listClients(req.host_id);
		res.json({ clients });
	} catch (err) {
		log.error({ err }, 'List OAuth clients error');
		res.status(500).json({ error: 'Failed to list OAuth clients' });
	}
});

router.post('/oauth/clients', requireTeamManager, async (req, res) => {
	try {
		const { client, client_secret } = await oauthService.registerClient({
			tenantId: req.tenantId,
			host_id: req.host_id,
			createdByUserId: req.userId,
			payload: req.body,
			source: 'manual',
		});

		auditService.log({
			action: 'create',
			resource: 'oauth_client',
			resource_id: client.client_id,
			user_id: req.userId,
			host_id: req.host_id,
			channel: auditCtx(req).channel,
			ip: req.ip,
			user_agent: req.headers['user-agent'],
			details: {
				client_name: client.client_name,
				redirect_uris: client.redirect_uris,
				token_endpoint_auth_method: client.token_endpoint_auth_method,
			},
		});

		res.status(201).json({ client, client_secret });
	} catch (err) {
		log.error({ err }, 'Create OAuth client error');
		res.status(400).json({ error: err.message || 'Failed to create OAuth client' });
	}
});

router.delete('/oauth/clients/:id', requireTeamManager, async (req, res) => {
	try {
		await oauthService.deleteClient(req.host_id, req.params.id, auditCtx(req));
		res.json({ message: 'OAuth client deleted' });
	} catch (err) {
		log.error({ err }, 'Delete OAuth client error');
		res.status(400).json({ error: err.message || 'Failed to delete OAuth client' });
	}
});

// ---- Access Tokens ----

router.get('/tokens', async (req, res) => {
	try {
		const user = await User.findById(req.userId);
		if (!user) return res.status(404).json({ error: 'User not found' });
		const tokens = (user.access_tokens || []).map((t) => ({
			_id: t._id,
			name: t.name,
			scope: t.scope,
			created_at: t.created_at,
		}));
		res.json({ tokens });
	} catch (err) {
		log.error({ err }, 'List tokens error');
		res.status(500).json({ error: 'Failed to list tokens' });
	}
});

router.post('/tokens', async (req, res) => {
	try {
		const { name, scope } = req.body;
		if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Token name required' });
		if (scope !== undefined) {
			if (scope !== 'knowledge:read') return res.status(400).json({ error: 'Unknown token scope' });
			if (!await hasScopedTokenAccess(req)) return res.status(403).json({ error: 'Scoped access tokens require Pro or Team.' });
		}

		const user = await queryForSave(User.findById(req.userId));
		if (!user) return res.status(404).json({ error: 'User not found' });

		const token = crypto.randomBytes(32).toString('hex');
		user.access_tokens.push({ token_hash: crypto.createHash('sha256').update(token).digest('hex'), name: name.trim(), ...(scope && { scope, host_id: req.host_id }) });
		await user.save();

		const entry = user.access_tokens[user.access_tokens.length - 1];
		res.status(201).json({ token, _id: entry._id, name: entry.name, scope: entry.scope, created_at: entry.created_at });
	} catch (err) {
		log.error({ err }, 'Create token error');
		res.status(500).json({ error: 'Failed to create token' });
	}
});

router.delete('/tokens/:id', async (req, res) => {
	try {
		if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Token not found' });
		const result = await User.updateOne({ _id: req.userId, 'access_tokens._id': req.params.id }, { $pull: { access_tokens: { _id: req.params.id } } });
		if (!result.matchedCount) return res.status(404).json({ error: 'Token not found' });

		res.json({ message: 'Token deleted' });
	} catch (err) {
		log.error({ err }, 'Delete token error');
		res.status(500).json({ error: 'Failed to delete token' });
	}
});

// ---- 2FA Disable ----

router.post('/2fa/disable', async (req, res) => {
	try {
		const user = await queryForSave(User.findById(req.userId).select('+totp_secret'));
		if (!user) return res.status(404).json({ error: 'User not found' });

		if (!user.totp_enabled) return res.json({ message: '2FA disabled' });
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (!/^\d{6}$/.test(code) || !user.totp_secret || !verifySync({ token: code, secret: user.totp_secret }).valid) return res.status(400).json({ error: 'Enter a valid authenticator code' });

		user.totp_enabled = false;
		user.totp_secret = undefined;
		await user.save();

		res.json({ message: '2FA disabled' });
	} catch (err) {
		log.error({ err }, '2FA disable error');
		res.status(500).json({ error: 'Failed to disable 2FA' });
	}
});

// ---- Passkeys ----

router.get('/passkeys', async (req, res) => {
	try {
		const passkeys = await UserPasskey.find({ user: req.userId }).select('name device_type backed_up browser_info transports last_used_at createdAt').lean();
		res.json({ passkeys });
	} catch (err) {
		log.error({ err }, 'List passkeys error');
		res.status(500).json({ error: 'Failed to list passkeys' });
	}
});

router.patch('/passkeys/:id', async (req, res) => {
	try {
		const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 100) : null;
		if (!name) return res.status(400).json({ error: 'Name is required' });
		const passkey = await UserPasskey.findOneAndUpdate(
			{ _id: req.params.id, user: req.userId },
			{ name },
			{ returnDocument: 'after' },
		);
		if (!passkey) return res.status(404).json({ error: 'Passkey not found' });
		res.json({ passkey: { _id: passkey._id, name: passkey.name } });
	} catch (err) {
		log.error({ err }, 'Rename passkey error');
		res.status(500).json({ error: 'Failed to rename passkey' });
	}
});

router.delete('/passkeys/:id', async (req, res) => {
	try {
		const passkey = await UserPasskey.findOneAndDelete({ _id: req.params.id, user: req.userId });
		if (!passkey) return res.status(404).json({ error: 'Passkey not found' });
		res.json({ message: 'Passkey deleted' });
	} catch (err) {
		log.error({ err }, 'Delete passkey error');
		res.status(500).json({ error: 'Failed to delete passkey' });
	}
});

// ---- Login sessions ----

function requireOwnBrowserSession(req, res, next) {
	if (!req.session?.userId || req.session.impersonating || req.headers.authorization) return res.status(403).json({ error: 'Sessions can only be managed from a signed-in browser' });
	next();
}

router.delete('/sessions/:id', requireOwnBrowserSession, async (req, res) => {
	try {
		const sids = await revokeUserSession(req.session.userId, req.params.id, req.sessionID);
		if (!sids.length) return res.status(404).json({ error: 'Session not found' });
		const revoked = sids.map(publicSessionId);
		await disconnectSessionSockets(revoked);
		res.json({ revoked });
	} catch (err) {
		log.error({ err, user_id: req.session.userId }, 'Revoke session error');
		res.status(500).json({ error: 'Failed to revoke session' });
	}
});

router.delete('/sessions', requireOwnBrowserSession, async (req, res) => {
	try {
		const sids = await revokeOtherUserSessions(req.session.userId, req.sessionID);
		const revoked = sids.map(publicSessionId);
		await disconnectSessionSockets(revoked);
		res.json({ revoked });
	} catch (err) {
		log.error({ err, user_id: req.session.userId }, 'Revoke other sessions error');
		res.status(500).json({ error: 'Failed to revoke sessions' });
	}
});

// ---- Notes File Import ----

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_DIR = path.join(__dirname, '..', 'assets', 'import');
if (!fs.existsSync(IMPORT_DIR)) fs.mkdirSync(IMPORT_DIR, { recursive: true });

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

router.post('/notes/import', async (req, res) => {
	const paths = new Set();
	let fileCount = 0;
	try {
		const form = formidable({
			uploadDir: IMPORT_DIR,
			keepExtensions: true,
			maxFileSize: MAX_FILE_SIZE,
			allowEmptyFiles: true,
			minFileSize: 0,
			// FilePond submits one document per request. Discard extra parts before writing them.
			filter: ({ name }) => ++fileCount === 1 && name === 'file',
			filename: (name, ext) => `${crypto.randomUUID()}${ext}`,
		});

		form.on('fileBegin', (_name, file) => paths.add(file.filepath));
		const [fields, files] = await form.parse(req);
		const project = (fields.project && fields.project[0]) || req.query.project;

		const f = files.file?.[0];
		if (fileCount !== 1 || !f?.filepath || !f.size) return res.status(400).type('text').send('Upload one non-empty file per request');
		const originalName = f.originalFilename || 'Untitled';
		const ext = path.extname(originalName).toLowerCase();
		const title = path.basename(originalName, ext) || 'Untitled';
		const filePath = f.filepath;

		try {
			await projectService.requireActiveProject(req.host_id, project);
			const detected = await detectFileType(filePath);
			const { text, html } = await extractText(filePath, detected.mimeType, originalName);

			if (!text && !html) {
				return res.status(415).type('text').send('No text content could be extracted from this file');
			}

			const note = await noteService.createNote(req.userId, req.host_id, {
				title,
				content: html,
				text_content: text,
				tags: ['imported'],
				project,
			}, auditCtx(req));

			res.type('text').send(String(note._id));
		} catch (err) {
			log.error({ err, file_name: originalName }, 'Import error');
			res.status(415).type('text').send(err.message);
		}
	} catch (err) {
		log.error({ err }, 'Notes import error');
		if (err?.code === 1010) {
			return res.status(400).type('text').send('No files uploaded');
		}
		res.status(500).type('text').send('Import failed: ' + err.message);
	} finally {
		for (const filePath of paths) await fs.promises.rm(filePath, { force: true }).catch((err) => log.warn({ err }, 'Temporary note upload cleanup failed'));
	}
});

// ---- Audit Logs ----

router.get('/audit-logs', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const result = await auditService.query({
			host_id: req.host_id,
			user_id: req.query.user_id,
			resource: req.query.resource,
			action: req.query.action,
			channel: req.query.channel,
			mcp_client: req.query.mcp_client,
			q: req.query.q,
			from: req.query.from,
			to: req.query.to,
			page: parseInt(req.query.page, 10) || 1,
			per_page: parseInt(req.query.per_page, 10) || 50,
		});
		res.json(result);
	} catch (err) {
		log.error({ err }, 'Audit logs error');
		res.status(500).json({ error: 'Failed to fetch audit logs' });
	}
});

// ---- Export ----

router.post('/export', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const user = await User.findById(req.userId);
		const doc = await exportService.startExport(req.userId, req.host_id, user.email, user.name);
		res.json({ message: 'Export started', export_id: doc._id });
	} catch (err) {
		if (err.message === 'An export is already in progress') {
			return res.status(409).json({ error: err.message });
		}
		log.error({ err }, 'Export start error');
		res.status(500).json({ error: 'Failed to start export' });
	}
});

router.get('/export/status', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		res.setHeader('Cache-Control', 'no-store');
		const doc = await exportService.getExportStatus(req.host_id);
		if (!doc) return res.json({ status: null });
		if (doc.status === 'ready' && !(new Date(doc.expires_at).getTime() > Date.now())) return res.json({ status: 'expired' });
		res.json({ status: doc.status, error: doc.error || undefined, expires_at: doc.expires_at, token: doc.status === 'ready' ? doc.token : undefined, email_sent: Boolean(doc.email_sent_at) });
	} catch (err) {
		log.error({ err }, 'Export status error');
		res.status(500).json({ error: 'Failed to get export status' });
	}
});

router.get('/export/download/:token', requireRestrictedSettingsAccess, async (req, res) => {
	try {
		const filePath = await exportService.getExportFile(req.params.token, req.host_id);
		if (!filePath) return res.status(404).json({ error: 'Export not found or expired' });
		res.download(filePath, 'streamient-export.zip');
	} catch (err) {
		log.error({ err }, 'Export download error');
		res.status(500).json({ error: 'Download failed' });
	}
});

router.use((err, req, res, next) => {
	if (res.headersSent) return next(err);
	const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
	if (status >= 500) log.error({ err }, 'API request failed');
	res.status(status).json({ error: status < 500 ? err.message : 'Request failed', ...(status < 500 && typeof err.code === 'string' ? { code: err.code, ...(err.limit ? { limit: err.limit } : {}) } : {}) });
});

export default router;

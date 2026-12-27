import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { isDeepStrictEqual } from 'node:util';
import { execFile } from 'node:child_process';
import { removeLinksForItem } from './graph_service.js';
import { hasProFeatureAccess } from './subscription_access_service.js';
import { Tenant, acquireTenantWork } from '../modules/tenancy.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import config from '../config.js';
import { publicLookup, validatePublicUrl } from '../modules/public_url.js';
import mongoose, { queryForSave } from '../model/mongoose.js';
import { simpleGit } from 'simple-git';
import matter from 'gray-matter';
import { marked } from 'marked';
import { noteMarkdownBody, parseFrontmatter } from '../modules/markdown.js';
import striptags from 'striptags';

import { GitRepo } from '../model/git_repo.js';
import { GitSyncLog } from '../model/git_sync_log.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import * as audit from './audit_service.js';
import { encrypt, decrypt } from '../modules/encryption.js';
import { getMongoCoordinator } from '../modules/cache.js';
import { emitToTenant } from '../modules/socket.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('git-sync');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GIT_REPOS_DIR = path.join(__dirname, '..', 'assets', 'git-repos');
fs.mkdirSync(GIT_REPOS_DIR, { recursive: true });

const MAX_SYNC_RUNS = 10;
const GIT_IGNORE_BATCH_SIZE = 128;
const syncLease = new AsyncLocalStorage();
const SYNC_LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

// ── Helpers ──

function repoDir(hostId, repoId) {
	return path.join(GIT_REPOS_DIR, hostId, repoId.toString());
}

export async function deleteGitRepoHostDirectory(hostId) {
	if (!/^[a-f\d]{24}$/i.test(hostId)) throw new Error('Invalid host storage scope');
	const dir = path.join(GIT_REPOS_DIR, hostId);
	await fs.promises.rm(dir, { recursive: true, force: true });
}

// Git/libcurl does its own DNS. Proxy every HTTP connection through the checked socket lookup,
// including redirects and dumb-HTTP alternates; Node-only preflight checks cannot constrain Git.
export async function createGitTransport(repoUrl, signal, { lookup = publicLookup } = {}) {
	if (!config.isHosted) return { git: (baseDir) => simpleGit({ baseDir, abort: signal }), checkIgnored: (dir, paths) => checkIgnored(dir, paths, { signal }), close: async () => {} };
	validatePublicUrl(repoUrl);
	const sockets = new Set();
	const track = (socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => socket.destroy());
		return socket;
	};
	const server = http.createServer((request, response) => {
		try {
			const url = validatePublicUrl(request.url);
			const headers = { ...request.headers, host: url.host };
			delete headers['proxy-authorization'];
			delete headers['proxy-connection'];
			const upstream = (url.protocol === 'https:' ? https : http).request(url, { method: request.method, headers, lookup, agent: false }, (reply) => {
				response.writeHead(reply.statusCode, reply.headers);
				reply.pipe(response);
			});
			upstream.on('socket', track);
			upstream.on('error', () => { if (response.headersSent) response.destroy(); else { response.writeHead(502); response.end(); } });
			request.on('aborted', () => upstream.destroy());
			response.on('close', () => upstream.destroy());
			request.pipe(upstream);
		} catch {
			response.writeHead(403);
			response.end();
		}
	});
	server.on('connection', track);
	server.on('connect', (request, socket, head) => {
		try {
			const url = validatePublicUrl(`https://${request.url}`);
			if (url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid tunnel destination');
			const upstream = track(net.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 443, lookup }));
			upstream.once('connect', () => {
				socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				if (head.length) upstream.write(head);
				socket.pipe(upstream).pipe(socket);
			});
			upstream.on('error', () => socket.destroy());
			socket.on('close', () => upstream.destroy());
			upstream.on('close', () => socket.destroy());
		} catch {
			socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
		}
	});
	await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	const stop = () => { for (const socket of sockets) socket.destroy(); server.close(); };
	signal?.addEventListener('abort', stop, { once: true });
	if (signal?.aborted) stop();
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'PAGER'));
	const gitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'http:https', GIT_TERMINAL_PROMPT: '0' };
	Object.assign(env, gitEnv, { NO_PROXY: '', no_proxy: '' });
	const proxy = `http://127.0.0.1:${server.address()?.port}`;
	const gitConfig = { 'http.proxy': proxy, 'remote.origin.proxy': proxy, 'core.hooksPath': '/dev/null', 'submodule.recurse': 'false', 'fetch.recurseSubmodules': 'false', 'http.followRedirects': 'initial' };
	return {
		git: (baseDir) => simpleGit({ baseDir, abort: signal, allowEnvironment: Object.keys(gitEnv), allowConfig: Object.keys(gitConfig), unsafe: { allowUnsafeHooksPath: true, allowUnsafeConfigPaths: true }, config: Object.entries(gitConfig).map(([key, value]) => `${key}=${value}`) }).env(env),
		checkIgnored: (dir, paths) => checkIgnored(dir, paths, { env, signal }),
		close: async () => { signal?.removeEventListener('abort', stop); stop(); },
	};
}

function cloneUrl(repoUrl, token) {
	if (!token) return repoUrl;
	try {
		const u = new URL(repoUrl);
		u.username = 'x-access-token';
		u.password = token;
		return u.toString();
	} catch {
		return repoUrl;
	}
}

function repoAuthUrl(gitRepo, token) {
	return cloneUrl(gitRepo.repo_url, token);
}

function resolveType(filePath, gitRepo) {
	const notesDir = cleanRepoPath(gitRepo.notes_path, 'notes');
	const memoriesDir = cleanRepoPath(gitRepo.memories_path, 'memories');
	const relative = filePath.replace(/\\/g, '/');
	if (relative.startsWith(`${memoriesDir}/`)) return 'memory';
	if (relative.startsWith(`${notesDir}/`)) return 'note';
	return 'note'; // default for root-level .md files
}

function parseMarkdownFile(content) {
	const { data: frontmatter, content: body, matter: header } = parseFrontmatter(content);
	if ((header?.trim() && !/\n---[ \t]*(?:\r?\n|$)/.test(content)) || !frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) throw new Error('Invalid Markdown frontmatter');
	if (frontmatter.title != null && typeof frontmatter.title !== 'string') throw new Error('Invalid Markdown title');
	if (frontmatter.tags != null && (!Array.isArray(frontmatter.tags) || frontmatter.tags.some(tag => typeof tag !== 'string'))) throw new Error('Invalid Markdown tags');
	if (frontmatter.type != null && typeof frontmatter.type !== 'string') throw new Error('Invalid Markdown type');
	return {
		title: frontmatter.title?.trim() || '',
		tags: frontmatter.tags || [],
		type: frontmatter.type || '', // 'note' | 'memory' — overrides directory mapping
		body: body.replace(/\r?\n$/, ''),
	};
}

function gitNoteBody(item, previous = '') {
	const body = noteMarkdownBody(item);
	const rendered = marked.parse(body).trim();
	// Marked inserts a newline between paragraphs. TipTap serializes adjacent paragraphs directly.
	if (item.content && rendered !== item.content.trim() && rendered.replaceAll('</p>\n<p>', '</p><p>') !== item.content.trim()) return null;
	if ((previous.match(/<table\b/gi) || []).length > (rendered.match(/<table\b/gi) || []).length) return null;
	return body;
}

function itemToMarkdown(type, item) {
	const fm = { title: item.title };
	if (item.tags?.length) fm.tags = item.tags;
	fm.type = type;
	const content = type === 'note' ? gitNoteBody(item) : item.content || '';
	if (content === null) return null;
	return matter.stringify({ content, data: {} }, fm);
}

// Patch only owned fields. Verify the result so unusual YAML cannot silently change other keys.
function linkedMarkdown(type, item, raw) {
	const { data, content } = parseFrontmatter(raw);
	const original = content.replace(/\r?\n$/, '');
	const note = type === 'note';
	const existingBody = note ? marked.parse(original).trim() : original;
	const localBody = note ? item.content || item.text_content || '' : item.content || '';
	const unchanged = note && item.content ? existingBody === localBody.trim() : original === localBody || content === localBody;
	let body = content;
	if (!unchanged) {
		const edited = note ? gitNoteBody(item, existingBody) : item.content || '';
		if (edited === null) return null;
		body = edited.endsWith('\n') ? edited : edited + '\n';
	}

	let header = raw.slice(0, raw.length - content.length);
	const changes = {};
	if ((data.title || path.basename(item.git_source.file_path, '.md')) !== item.title) changes.title = item.title;
	if (!sameStringList(importedTags(data), item.tags || [])) changes.tags = item.tags || [];
	const newline = raw.includes('\r\n') ? '\r\n' : '\n';
	for (const [key, value] of Object.entries(changes)) {
		if (!header) header = '---' + newline + '---' + newline;
		const field = key + ': ' + JSON.stringify(value);
		const pattern = new RegExp('^' + key + '[ \\t]*:[^\\n]*(?:\\n(?:[ \\t]+|-[ \\t]+)[^\\n]*)*', 'm');
		const current = header.match(pattern);
		if (current && /\s#/.test(current[0])) {
			const scalar = current[0].slice(current[0].indexOf(':') + 1).trim();
			if (!/^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')$/.test(scalar) && scalar !== JSON.stringify(data[key])) return null;
		}
		if (current) header = header.replace(pattern, (line) => field + (line.endsWith('\r') ? '\r' : ''));
		else header = header.replace(/\n---[ \t]*(?:\r?\n)?$/, (end) => '\n' + field + newline + end.slice(1));
	}
	const result = header + body;
	try {
		const parsed = parseFrontmatter(result);
		if (parsed.content !== body || !isDeepStrictEqual(parsed.data, { ...data, ...changes })) return null;
	} catch {
		return null;
	}
	return result;
}

function fileSha(content) {
	return crypto.createHash('sha1').update(content, 'utf8').digest('hex');
}

function createSyncSummary() {
	const startedAt = new Date();
	return {
		imported_files: 0,
		exported_files: 0,
		trashed_items: 0,
		imported_commits: 0,
		conflicts: 0,
		skipped: 0,
		started_at: startedAt,
		finished_at: null,
		duration_ms: 0,
		message: '',
		conflict_details: [],
		conflict_paths: new Set(),
	};
}

function finalizeSummary(summary, status, message = '') {
	const finishedAt = new Date();
	summary.finished_at = finishedAt;
	summary.duration_ms = finishedAt.getTime() - new Date(summary.started_at).getTime();
	summary.message = message;
	return {
		status,
		started_at: summary.started_at,
		finished_at: summary.finished_at,
		duration_ms: summary.duration_ms,
		imported_files: summary.imported_files,
		exported_files: summary.exported_files,
		trashed_items: summary.trashed_items,
		imported_commits: summary.imported_commits,
		conflicts: summary.conflicts,
		skipped: summary.skipped,
		message: summary.message,
	};
}

function recordConflict(summary, type, filePath, reason) {
	summary.conflicts++;
	summary.conflict_details.push({ type, file_path: filePath, reason });
	if (filePath) summary.conflict_paths.add(filePath);
}

function isLocalChangeNewer(doc) {
	const lastSyncedAt = doc.git_source?.last_synced_at ? new Date(doc.git_source.last_synced_at).getTime() : 0;
	const updatedAt = doc.updatedAt ? new Date(doc.updatedAt).getTime() : 0;
	const version = doc.git_source?.synced_version;
	return version ? updatedAt !== new Date(version).getTime() : updatedAt > lastSyncedAt;
}

// The version guard for a conditional import write: the record must still be exactly the
// snapshot this run read, so a concurrent user edit during the git-history await loses the write.
function importVersionGuard(existing, hostId) {
	const guard = { _id: existing._id, host_id: hostId, updatedAt: existing.updatedAt };
	if (existing.git_source?.last_sha !== undefined) guard['git_source.last_sha'] = existing.git_source.last_sha;
	return guard;
}

function cleanRepoPath(value, fallback = '') {
	const candidate = value || fallback;
	if (typeof candidate !== 'string' || candidate.includes('\\') || candidate.includes('\0') || path.posix.isAbsolute(candidate) || /^[a-z]:/i.test(candidate) || candidate.split('/').some((part) => part === '..' || part === '.')) throw new Error('Unsafe Git repository path');
	return candidate.split('/').filter(Boolean).join('/');
}

function cleanSyncBase(value) {
	return value === '/' || !value ? '' : cleanRepoPath(value);
}

function validateRepoSettings(data) {
	validateRepoPaths(data);
	for (const field of ['branch', 'sync_path', 'repo_url']) {
		if (data[field] !== undefined && typeof data[field] !== 'string') throw Object.assign(new Error(`${field} must be a string`), { status: 400 });
	}
	for (const [field, minimum] of [['sync_interval', 5], ['commit_history_days', 1]]) {
		if (data[field] !== undefined && (!Number.isSafeInteger(data[field]) || data[field] < minimum)) throw Object.assign(new Error(`${field} must be an integer of at least ${minimum}`), { status: 400 });
	}
}

function validateRepoPaths(data) {
	const dirs = [cleanSyncBase(data.sync_path), cleanRepoPath(data.notes_path, 'notes'), cleanRepoPath(data.memories_path, 'memories')];
	if (dirs.some((dir) => dir.split('/').some((name) => name.startsWith('.')))) throw new Error('Unsafe Git repository path: hidden directories are not synchronized');
}

// Reject symlinks, including dangling links and directory components, before any I/O.
function containedRepoPath(dir, ...parts) {
	const relative = parts.map((part) => cleanRepoPath(part)).filter(Boolean).join('/');
	const root = path.resolve(dir);
	let current = root;
	for (const component of ['', ...relative.split('/').filter(Boolean)]) {
		current = path.join(current, component);
		try {
			if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Unsafe Git repository symlink');
		} catch (err) {
			if (err.code !== 'ENOENT') throw err;
		}
	}
	return path.join(root, relative);
}

function safeFileName(value) {
	return (value || 'Untitled').replace(/^\.+/, '_').replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);
}

function slugTag(value) {
	return String(value || '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
}

function compactRun(run) {
	return {
		status: run.status,
		started_at: run.started_at,
		finished_at: run.finished_at,
		duration_ms: run.duration_ms,
		imported_files: run.imported_files,
		exported_files: run.exported_files,
		trashed_items: run.trashed_items,
		imported_commits: run.imported_commits,
		conflicts: run.conflicts,
		skipped: run.skipped,
		message: run.message,
	};
}

function syncLogDetails(summary) {
	if (!summary) return {};
	return {
		imported_files: summary.imported_files || 0,
		exported_files: summary.exported_files || 0,
		trashed_items: summary.trashed_items || 0,
		imported_commits: summary.imported_commits || 0,
		conflicts: summary.conflicts || 0,
		skipped: summary.skipped || 0,
		duration_ms: summary.duration_ms || 0,
	};
}

async function logSyncEvent(gitRepo, level, message, details = {}) {
	if (mongoose.connection.readyState !== 1) return;
	try {
		await GitSyncLog.create({
			repo: gitRepo._id,
			project: gitRepo.project,
			host_id: gitRepo.host_id,
			level,
			message,
			details,
		});
		await GitSyncLog.deleteMany({
			host_id: gitRepo.host_id,
			repo: gitRepo._id,
			createdAt: { $lt: new Date(Date.now() - SYNC_LOG_RETENTION_MS) },
		});
	} catch (err) {
		log.warn({ err, repo_id: gitRepo._id }, 'Git sync log cleanup failed');
	}
}

function syncSummaryForStorage(summary) {
	return {
		imported_files: summary.imported_files,
		exported_files: summary.exported_files,
		trashed_items: summary.trashed_items,
		imported_commits: summary.imported_commits,
		conflicts: summary.conflicts,
		skipped: summary.skipped,
		started_at: summary.started_at,
		finished_at: summary.finished_at,
		duration_ms: summary.duration_ms,
		message: summary.message,
	};
}

function validDateOrNull(value) {
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

function gitRelativePath(syncBase, relPath) {
	const normalizedBase = cleanSyncBase(syncBase);
	return normalizedBase ? path.posix.join(normalizedBase, relPath) : relPath;
}

async function getFileGitDates(git, syncBase, mdFiles) {
	const output = await git.raw(['log', '--name-status', '-z', '--find-renames', '--format=%x00%cI%x1f%s', '--', '*.md']);
	const histories = new Map(mdFiles.map((file) => [file, []]));
	const tracked = new Map(mdFiles.map((file) => [gitRelativePath(syncBase, file), new Set([file])]));
	const fields = output.split('\0');
	let entry;
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i].replace(/^\n/, '');
		if (!field) continue;
		if (field.includes('\x1f')) {
			const [rawDate, ...subject] = field.split('\x1f');
			entry = { date: validDateOrNull(rawDate), subject: subject.join(' ') };
			continue;
		}
		const oldPath = fields[++i];
		const renamed = /^[RC]/.test(field);
		const filePath = renamed ? fields[++i] : oldPath;
		const targets = tracked.get(filePath);
		if (!targets || !entry?.date) continue;
		for (const target of targets) histories.get(target).push(entry);
		if (field.startsWith('R')) {
			tracked.delete(filePath);
			tracked.set(oldPath, new Set([...(tracked.get(oldPath) || []), ...targets]));
		} else if (field === 'A' || field.startsWith('C')) tracked.delete(filePath);
	}
	const datesByPath = new Map();
	for (const [file, entries] of histories) {
		const userEntries = entries.filter((item) => !item.subject.startsWith('Streamient sync ') && !item.subject.startsWith('Kumbukum sync '));
		const dates = (userEntries.length ? userEntries : entries).map((item) => item.date);
		const fallback = new Date();
		datesByPath.set(file, { createdAt: dates.at(-1) || fallback, updatedAt: dates[0] || fallback });
	}
	return datesByPath;
}

function sameStringList(left = [], right = []) {
	if (left.length !== right.length) return false;
	return left.every((value, index) => value === right[index]);
}

function importedTags(parsed) {
	return Array.isArray(parsed.tags) && parsed.tags.length ? parsed.tags : ['git-sync'];
}

function importedContentMatchesGit(doc, type, parsed, title) {
	if (!doc) return false;
	if (doc.title !== title) return false;
	const expectedTags = importedTags(parsed);
	if (!sameStringList(doc.tags || [], expectedTags)) return false;
	if (type === 'memory') return (doc.content || '') === (parsed.body || '');

	const html = marked.parse(parsed.body);
	return (doc.content || '') === html;
}

export function maintainGitSyncLock(lock, { coordinator = getMongoCoordinator(), ttlMs = 600000, heartbeatMs = 20000 } = {}) {
	const controller = new AbortController();
	let deadline;
	let renewing;
	let closed = false;
	const lost = () => controller.abort(new Error('Git sync lease lost'));
	const assert = () => {
		if (Date.now() >= new Date(lock.expiresAt).getTime()) lost();
		controller.signal.throwIfAborted();
	};
	const armDeadline = () => { clearTimeout(deadline); deadline = setTimeout(lost, Math.max(0, new Date(lock.expiresAt).getTime() - Date.now())); deadline.unref(); };
	const renew = async (session) => {
		assert();
		const now = new Date();
		const expiresAt = new Date(now.getTime() + ttlMs);
		try {
			const result = await coordinator.collection.updateOne({ namespace: coordinator.namespace, kind: 'lock', token: lock.token, expires_at: { $gt: now } }, { $set: { expires_at: expiresAt, updated_at: now } }, { session });
			assert();
			if (result.matchedCount !== 1) throw new Error('Git sync lease lost');
			if (!session) { lock.expiresAt = expiresAt; armDeadline(); }
		} catch (err) { lost(); throw err; }
	};
	armDeadline();
	const timer = setInterval(() => {
		if (!renewing && !controller.signal.aborted) renewing = renew().catch(() => {}).finally(() => { renewing = null; });
	}, heartbeatMs);
	timer.unref();
	return {
		signal: controller.signal,
		assert,
		// Updating the lock in the same transaction fences database writes against a replacement owner.
		write: (callback) => mongoose.connection.transaction(async (session) => {
			await renew(session);
			const result = await callback(session);
			assert();
			return result;
		}),
		close: async () => { if (closed) return; closed = true; lost(); clearInterval(timer); clearTimeout(deadline); await renewing; clearTimeout(deadline); await coordinator.releaseLock(lock); },
	};
}

async function syncMutation(callback) {
	const lease = syncLease.getStore();
	return lease ? lease.write(callback) : callback(undefined);
}

// ── CRUD ──

// Existing repos predate sync_mode and relied on bidirectional push. Without this, the
// schema default (read_only) would silently disable their export on the next sync, so
// backfill them to read_write to preserve behavior. New repos default to read_only.
export async function backfillGitSyncMode() {
	const result = await GitRepo.updateMany(
		{ sync_mode: { $exists: false } },
		{ $set: { sync_mode: 'read_write' } },
		{ timestamps: false },
	);
	if (result?.modifiedCount > 0) log.info({ updates: result.modifiedCount }, 'Git repo sync_mode backfilled');
	return { sync_mode: result?.modifiedCount || 0 };
}

function publicGitRepo(repo) {
	if (!repo) return null;
	return { ...(repo.toObject?.({ virtuals: true }) ?? repo), auth_token: repo.auth_token ? '••••••••' : '' };
}

export async function createGitRepo(userId, hostId, data, ctx = {}) {
	validateRepoSettings(data);
	if (config.isHosted && data.repo_url !== undefined) validatePublicUrl(data.repo_url);
	const tokenEncrypted = data.auth_token ? encrypt(data.auth_token) : '';
	const { projectId: project, release, publish } = await acquireProjectWrite(hostId, data.project, ctx);
	let repo;
	try {
		repo = await publish(async (session) => {
			const payload = {
				project,
				owner: userId,
				host_id: hostId,
				name: data.name || '',
				repo_url: data.repo_url,
				branch: data.branch || 'main',
				auth_token: tokenEncrypted,
				sync_interval: data.sync_interval ?? 10,
				enabled: data.enabled !== false,
				sync_mode: data.sync_mode === 'read_write' ? 'read_write' : 'read_only',
				notes_path: data.notes_path || 'notes',
				memories_path: data.memories_path || 'memories',
				sync_path: data.sync_path || '/',
				trash_on_delete: data.trash_on_delete !== false,
				commit_sync_enabled: data.commit_sync_enabled !== false,
				commit_history_days: data.commit_history_days ?? 90,
			};
			if (session) return (await GitRepo.create([payload], { session }))[0];
			return GitRepo.create(payload);
		});
	} finally {
		await release();
	}
	audit.log({ action: 'create', resource: 'git_repo', resource_id: repo._id.toString(), user_id: userId, host_id: hostId, ...ctx });
	return publicGitRepo(repo);
}

export async function listGitRepos(hostId, projectId) {
	const query = { host_id: hostId };
	if (projectId) query.project = projectId;
	const repos = await GitRepo.find(query).sort({ createdAt: -1 }).lean();
	return repos.map(publicGitRepo);
}

export async function getGitRepo(hostId, repoId) {
	const repo = await GitRepo.findOne({ _id: repoId, host_id: hostId }).lean();
	return publicGitRepo(repo);
}

export async function listSyncLogs(hostId, repoId, limit = 200) {
	const repo = await GitRepo.findOne({ _id: repoId, host_id: hostId }).select('_id').lean();
	if (!repo) return null;

	const since = new Date(Date.now() - SYNC_LOG_RETENTION_MS);
	return GitSyncLog.find({
		host_id: hostId,
		repo: repoId,
		createdAt: { $gte: since },
	})
		.sort({ createdAt: -1 })
		.limit(Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500))
		.lean();
}

async function acquireSyncLease(repoId) {
	const lock = await getMongoCoordinator().acquireLock(`git-sync:${repoId.toString().toLowerCase()}`, { ttlMs: 600000 });
	if (!lock) throw Object.assign(new Error('Git sync or settings update already in progress'), { code: 'git_sync_busy', status: 409 });
	return maintainGitSyncLock(lock);
}

async function checkRepoUpdate(hostId, repoId, update) {
	const existing = await GitRepo.findOne({ _id: repoId, host_id: hostId }).lean();
	if (!existing) return false;
	const next = { ...existing, ...update };
	const dir = repoDir(hostId, repoId);
	const base = cleanSyncBase(next.sync_path);
	containedRepoPath(dir, base, cleanRepoPath(next.notes_path, 'notes'));
	containedRepoPath(dir, base, cleanRepoPath(next.memories_path, 'memories'));
	if (next.repo_url === existing.repo_url && (next.branch || 'main') === (existing.branch || 'main') && base === cleanSyncBase(existing.sync_path)) return true;
	const linked = { host_id: hostId, 'git_source.repo_id': repoId };
	if (await Note.exists(linked) || await Memory.exists({ host_id: hostId, $or: [{ 'git_source.repo_id': repoId }, { 'git_commit.repo_id': repoId }] })) {
		throw Object.assign(new Error('This repository has linked records. Add a separate repository to change the URL, branch, or sync folder.'), { status: 409, code: 'git_source_linked' });
	}
	return true;
}

export async function updateGitRepo(hostId, repoId, data, ctx = {}) {
	validateRepoSettings(data);
	if (config.isHosted && data.repo_url !== undefined) validatePublicUrl(data.repo_url);
	const update = {};
	for (const field of ['name', 'repo_url', 'branch', 'sync_interval', 'enabled', 'sync_mode', 'notes_path', 'memories_path', 'sync_path', 'trash_on_delete', 'commit_sync_enabled', 'commit_history_days']) {
		if (data[field] !== undefined) update[field] = data[field];
	}
	if (data.auth_token !== undefined) update.auth_token = data.auth_token ? encrypt(data.auth_token) : '';
	const lease = await acquireSyncLease(repoId);
	try {
		const checkPaths = ['repo_url', 'branch', 'sync_path', 'notes_path', 'memories_path'].some((field) => update[field] !== undefined);
		if (checkPaths && !await checkRepoUpdate(hostId, repoId, update)) return null;
		const repo = await lease.write((session) => GitRepo.findOneAndUpdate({ _id: repoId, host_id: hostId }, { $set: update }, { returnDocument: 'after', runValidators: true, session }));
		if (repo) audit.log({ action: 'update', resource: 'git_repo', resource_id: repoId, host_id: hostId, ...ctx });
		return publicGitRepo(repo);
	} finally {
		await lease.close();
	}
}

export async function deleteGitRepo(hostId, repoId, ctx = {}) {
	const lease = await acquireSyncLease(repoId);
	try {
		const repo = await lease.write((session) => GitRepo.findOneAndDelete({ _id: repoId, host_id: hostId }, { session }));
		if (repo) {
			await fs.promises.rm(repoDir(hostId, repoId), { recursive: true, force: true });
			if (mongoose.connection.readyState === 1) await GitSyncLog.deleteMany({ host_id: hostId, repo: repo._id });
			audit.log({ action: 'delete', resource: 'git_repo', resource_id: repoId, host_id: hostId, ...ctx });
		}
		return publicGitRepo(repo);
	} finally {
		await lease.close();
	}
}

// ── Sync ──

async function prepareSyncRepo(repoId, userId, hostId, ctx = { channel: 'api' }) {
	const lease = ctx.skip_lock ? null : await acquireSyncLease(repoId);
	try {
		const gitRepoDoc = await queryForSave(GitRepo.findOne({ _id: repoId, host_id: hostId }));
		if (!gitRepoDoc) throw new Error('Git repo not found');
		if (!gitRepoDoc.enabled) throw new Error('Git sync is disabled for this repo');
		validateRepoPaths(gitRepoDoc);
		await requireActiveProject(hostId, gitRepoDoc.project);

		const summary = createSyncSummary();
		gitRepoDoc.last_sync_status = 'in_progress';
		gitRepoDoc.last_sync_error = '';
		gitRepoDoc.last_sync_summary = syncSummaryForStorage(summary);
		await (lease ? lease.write((session) => gitRepoDoc.save({ session })) : gitRepoDoc.save());
		await logSyncEvent(gitRepoDoc, 'info', 'Sync started', { channel: ctx.channel || 'api', user_id: userId });

		return { gitRepoDoc, summary, lease };
	} catch (err) {
		await lease?.close();
		throw err;
	}
}

export async function startSyncRepo(repoId, userId, hostId, ctx = { channel: 'api' }) {
	const prepared = await prepareSyncRepo(repoId, userId, hostId, ctx);

	setImmediate(async () => {
		try {
			await syncLease.run(prepared.lease, () => executeSyncRepo(repoId, userId, hostId, ctx, prepared.gitRepoDoc, prepared.summary, prepared.lease));
		} catch (err) {
			log.error({ err, repo_id: repoId }, 'Git sync failed');
		} finally {
			await prepared.lease?.close();
		}
	});

	return syncSummaryForStorage(prepared.summary);
}

export async function syncRepo(repoId, userId, hostId, ctx = { channel: 'api' }) {
	const prepared = await prepareSyncRepo(repoId, userId, hostId, ctx);
	try {
		return await syncLease.run(prepared.lease, () => executeSyncRepo(repoId, userId, hostId, ctx, prepared.gitRepoDoc, prepared.summary, prepared.lease));
	} finally {
		await prepared.lease?.close();
	}
}

async function executeSyncRepo(repoId, userId, hostId, ctx, gitRepoDoc, summary, lease) {
	const releaseAccountWork = await acquireTenantWork(hostId);
	let transport;
	// Each lease owns its checkout, so a paused former owner cannot corrupt its successor.
	const dir = lease ? path.join(repoDir(hostId, repoId), crypto.randomUUID()) : repoDir(hostId, repoId);
	try {
	try {
		validateRepoPaths(gitRepoDoc);
		await requireActiveProject(hostId, gitRepoDoc.project);
		const token = gitRepoDoc.auth_token ? decrypt(gitRepoDoc.auth_token) : '';
		const branch = gitRepoDoc.branch || 'main';

		transport = await createGitTransport(gitRepoDoc.repo_url, lease?.signal);
		fs.mkdirSync(dir, { recursive: true });
		const localGit = transport.git(dir);
		const branchRef = `refs/heads/${branch}`;
		await localGit.raw(['check-ref-format', branchRef]);
		if (!fs.existsSync(path.join(dir, '.git'))) {
			await localGit.init();
			await localGit.addRemote('origin', gitRepoDoc.repo_url);
		} else {
			await localGit.remote(['set-url', 'origin', gitRepoDoc.repo_url]);
		}
		await logSyncEvent(gitRepoDoc, 'info', 'Fetching repository updates', { branch });
		await localGit.fetch(repoAuthUrl(gitRepoDoc, token), branchRef);
		await localGit.checkout(['--force', '-B', branch, 'FETCH_HEAD']);

		const syncBase = cleanSyncBase(gitRepoDoc.sync_path);

		await logSyncEvent(gitRepoDoc, 'info', 'Importing markdown files', { sync_path: syncBase || '/' });
		const beforePull = syncLogDetails(summary);
		await pullFromGit(localGit, dir, syncBase, gitRepoDoc, userId, hostId, ctx, summary);
		await logSyncEvent(gitRepoDoc, 'info', 'Markdown import complete', {
			imported_files: summary.imported_files - beforePull.imported_files,
			trashed_items: summary.trashed_items - beforePull.trashed_items,
			conflicts: summary.conflicts - beforePull.conflicts,
			skipped: summary.skipped - beforePull.skipped,
		});

		if (gitRepoDoc.commit_sync_enabled !== false) {
			await logSyncEvent(gitRepoDoc, 'info', 'Importing git commits');
			const beforeCommits = syncLogDetails(summary);
			await importCommits(localGit, gitRepoDoc, userId, hostId, summary);
			await logSyncEvent(gitRepoDoc, 'info', 'Commit import complete', {
				imported_commits: summary.imported_commits - beforeCommits.imported_commits,
				skipped: summary.skipped - beforeCommits.skipped,
			});
		}

		if (gitRepoDoc.sync_mode === 'read_write') {
			await logSyncEvent(gitRepoDoc, 'info', 'Exporting local changes to Git');
			const beforePush = syncLogDetails(summary);
			await pushToGit(localGit, dir, syncBase, gitRepoDoc, hostId, token, summary, (paths) => transport.checkIgnored(dir, paths));
			await logSyncEvent(gitRepoDoc, 'info', 'Git export complete', {
				exported_files: summary.exported_files - beforePush.exported_files,
				skipped: summary.skipped - beforePush.skipped,
			});
		} else {
			await logSyncEvent(gitRepoDoc, 'info', 'Read-only repo: skipping export to Git');
		}

		gitRepoDoc.last_sync_status = 'success';
		gitRepoDoc.last_synced_at = new Date();
		gitRepoDoc.last_sync_error = '';
		const run = finalizeSummary(summary, 'success', summary.conflicts ? 'Sync complete with conflicts' : 'Sync complete');
		gitRepoDoc.last_sync_summary = syncSummaryForStorage(summary);
		gitRepoDoc.sync_runs = [compactRun(run), ...(gitRepoDoc.sync_runs || [])].slice(0, MAX_SYNC_RUNS);
		await syncMutation((session) => gitRepoDoc.save({ session }));
		await logSyncEvent(gitRepoDoc, summary.conflicts ? 'warning' : 'success', run.message, syncLogDetails(summary));

		if (!ctx.skip_audit) audit.log({ action: 'import', resource: 'git_repo', resource_id: repoId, user_id: userId, host_id: hostId, ...ctx });
		return { ...syncSummaryForStorage(summary), conflict_details: summary.conflict_details };
	} catch (err) {
		lease?.assert();
		finalizeSummary(summary, 'failed', err.message);
		gitRepoDoc.last_sync_status = 'failed';
		gitRepoDoc.last_sync_error = err.message;
		gitRepoDoc.last_sync_summary = syncSummaryForStorage(summary);
		gitRepoDoc.sync_runs = [compactRun({ ...summary, status: 'failed' }), ...(gitRepoDoc.sync_runs || [])].slice(0, MAX_SYNC_RUNS);
		await syncMutation((session) => gitRepoDoc.save({ session }));
		await logSyncEvent(gitRepoDoc, 'error', `Sync failed: ${err.message}`, syncLogDetails(summary));
		throw err;
	} finally {
		// Imports commit per record, even if a later file or push fails.
		const changed = summary.imported_files || summary.imported_commits || summary.trashed_items || summary.exported_files;
		if (changed || gitRepoDoc.last_sync_status === 'success') emitToTenant(hostId, 'counts:refresh');
		if (changed) emitToTenant(hostId, 'records:refresh', { project: String(gitRepoDoc.project) });
	}
	} finally { await transport?.close(); if (lease) await fs.promises.rm(dir, { recursive: true, force: true }); await releaseAccountWork(); }
}

async function pullFromGit(git, dir, syncBase, gitRepo, userId, hostId, ctx, summary) {
	const mdFiles = await findMarkdownFiles(git, dir, syncBase);
	const query = { host_id: hostId, 'git_source.repo_id': gitRepo._id };
	const [notes, memories] = await Promise.all([Note.find(query).select('+obsidian_source.export_pending').lean(), Memory.find(query).select('+obsidian_source.export_pending').lean()]);
	for (const item of [...notes, ...memories]) if (item.git_source?.file_path) containedRepoPath(dir, syncBase, item.git_source.file_path);
	const notesByPath = new Map(notes.map((item) => [item.git_source?.file_path, item]));
	const memoriesByPath = new Map(memories.map((item) => [item.git_source?.file_path, item]));
	summary.linked_paths = new Set([...notesByPath.keys(), ...memoriesByPath.keys()]);
	const datesByPath = mdFiles.length ? await getFileGitDates(git, syncBase, mdFiles) : new Map();

	for (const relPath of mdFiles) {
		const absPath = containedRepoPath(dir, syncBase, relPath);
		const fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		let raw;
		try { raw = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
		const sha = fileSha(raw);
		const existingNote = notesByPath.get(relPath);
		const existingMemory = memoriesByPath.get(relPath);
		let parsed;
		try {
			parsed = parseMarkdownFile(raw);
		} catch {
			const type = existingNote ? 'note' : existingMemory ? 'memory' : resolveType(relPath, gitRepo);
			recordConflict(summary, type, relPath, 'Invalid or unsupported Markdown frontmatter');
			continue;
		}
		const tags = importedTags(parsed);
		const type = (parsed.type || resolveType(relPath, gitRepo)) === 'memory' ? 'memory' : 'note';
		const title = parsed.title || path.basename(relPath, '.md');
		if ((existingNote && type !== 'note') || (existingMemory && type !== 'memory')) {
			recordConflict(summary, existingNote ? 'note' : 'memory', relPath, 'Git file type conflicts with its linked record');
			continue;
		}

		const existing = existingNote || existingMemory;
		const Model = type === 'note' ? Note : Memory;
		const fileDates = datesByPath.get(relPath);
		if (existing?.in_trash) {
			recordConflict(summary, type, relPath, 'The linked record is in trash. Restore it before syncing.');
			continue;
		}
		if (existing?.git_source.pending_sha) {
			const source = existing.git_source;
			if (source.pending_sha === sha) {
				await finishGitExport(Model, existing._id, hostId, source);
			} else if (source.last_sha !== sha || await wasPushed(git, source, summary)) {
				recordConflict(summary, type, relPath, 'Git changed during an interrupted export');
			}
			continue;
		}
		if (existing && existing.git_source.last_sha === sha) {
			// A history date is metadata. Never roll an edit version back, even after a local push.
			if (existing.git_source.origin !== 'import') continue;
			const dirty = isLocalChangeNewer(existing);
			if (dirty && !importedContentMatchesGit(existing, type, parsed, title)) continue;
			if (!dirty && existing.git_source.updated_at?.getTime() === fileDates.updatedAt.getTime()) continue;
			const $set = { 'git_source.updated_at': fileDates.updatedAt, 'git_source.synced_version': existing.updatedAt };
			const applied = await syncMutation((session) => Model.findOneAndUpdate(importVersionGuard(existing, hostId), { $set }, { timestamps: false, session }));
			if (!applied) recordConflict(summary, type, relPath, 'Changed locally while syncing');
			continue;
		}
		if (existing && hasObsidianSource(existing)) {
			recordConflict(summary, type, relPath, 'Git changed an Obsidian-linked record');
			continue;
		}
		if (existing && isLocalChangeNewer(existing)) {
			recordConflict(summary, type, relPath, 'Both Git and Streamient changed since the last sync');
			continue;
		}

		const now = new Date();
		const content = type === 'note' ? marked.parse(parsed.body) : parsed.body;
		const fields = { title, content, tags };
		if (type === 'note') fields.text_content = striptags(content);
		const updatedAt = existing ? new Date(Math.max(now.getTime(), existing.updatedAt.getTime() + 1)) : fileDates.updatedAt > now ? now : fileDates.updatedAt;
		const git_source = { repo_id: gitRepo._id, file_path: relPath, last_sha: sha, last_synced_at: now, synced_version: updatedAt, updated_at: fileDates.updatedAt, origin: 'import' };
		if (existing) {
			const $set = { ...fields, git_source, updatedAt, is_indexed: false };
			const applied = await syncMutation((session) => Model.findOneAndUpdate({ ...importVersionGuard(existing, hostId), ...withoutObsidianSource() }, { $set }, { timestamps: false, session }));
			if (!applied) { recordConflict(summary, type, relPath, 'Changed locally while syncing'); continue; }
		} else {
			const gate = await acquireProjectWrite(hostId, gitRepo.project, { withOwnership: syncMutation });
			try {
				await gate.publish((session) => Model.create([{ ...fields, project: gitRepo.project, owner: userId, host_id: hostId, git_source, git_imported_at: now, createdAt: fileDates.createdAt > now ? now : fileDates.createdAt, updatedAt }], { timestamps: false, session }));
			} finally {
				await gate.release();
			}
		}
		summary.imported_files++;
	}

	await trashDeletedGitItems(gitRepo, hostId, new Set(mdFiles), summary, notes, memories, git, syncBase);
}

function hasObsidianSource(item) {
	const source = item.obsidian_source;
	return source?.file_id != null || source?.connection_id != null || source?.export_pending !== undefined;
}

// Linking can leave updatedAt unchanged. Fence Git mutations against a new vault link.
function withoutObsidianSource() {
	return { 'obsidian_source.file_id': null, 'obsidian_source.connection_id': null, 'obsidian_source.export_pending': { $exists: false } };
}

async function trashDeletedGitItems(gitRepo, hostId, activeFilePaths, summary, notes, memories, git, syncBase) {
	for (const [Model, type, items] of [[Note, 'note', notes], [Memory, 'memory', memories]]) {
		for (const item of items) {
			const source = item.git_source;
			const filePath = source?.file_path;
			if (item.in_trash || (type === 'memory' && item.git_commit?.repo_id != null) || !filePath || activeFilePaths.has(filePath)) continue;
			if (source.pending_sha) {
				if (source.last_sha || await wasPushed(git, source, summary)) recordConflict(summary, type, filePath, 'Git deleted the file during an interrupted export');
				continue;
			}
			if (hasObsidianSource(item)) {
				recordConflict(summary, type, filePath, 'Git deleted the file for an Obsidian-linked record');
				continue;
			}
			if (!activeFilePaths.size) {
				recordConflict(summary, type, filePath, 'Git tree contains no Markdown files; deletion skipped to protect linked items');
				continue;
			}
			const hidden = filePath.split('/').some((name) => name.startsWith('.'));
			const unverified = source.origin === 'push' && !source.synced_version;
			if (hidden || (unverified && (await git.checkIgnore(['--', './' + gitRelativePath(syncBase, filePath)])).length)) {
				recordConflict(summary, type, filePath, 'Hidden or ignored Git file, deletion skipped');
				continue;
			}
			if (isLocalChangeNewer(item)) {
				recordConflict(summary, type, filePath, 'Git deleted the file but Streamient has newer local edits');
				continue;
			}
			if (!gitRepo.trash_on_delete) {
				summary.skipped++;
				continue;
			}
			const trashed = await syncMutation(async (session) => {
				const result = await Model.findOneAndUpdate({ ...importVersionGuard(item, hostId), ...withoutObsidianSource(), in_trash: { $ne: true } }, {
					$set: { in_trash: true, trashed_at: new Date(), is_indexed: false },
				}, { session });
				if (result) await removeLinksForItem(hostId, item._id, session);
				return result;
			});
			if (!trashed) { recordConflict(summary, type, filePath, 'Changed locally while syncing'); continue; }
			summary.trashed_items++;
		}
	}
}

// Ensure a brand-new item never clobbers an existing repo file: if the target path is
// already taken (by a pre-existing repo file or another item written this run), pick the
// next free `name-N.md`. Import runs before push, so the clone reflects the remote here.
function resolveNonCollidingPath(dir, syncBase, relPath, linkedPaths) {
	if (!linkedPaths.has(relPath) && !fs.existsSync(containedRepoPath(dir, syncBase, relPath))) return relPath;
	const dirName = path.dirname(relPath);
	const ext = path.extname(relPath);
	const base = path.basename(relPath, ext);
	const join = (name) => path.join(dirName, name).split(path.sep).join('/');
	for (let i = 2; i < 1000; i++) {
		const candidate = join(`${base}-${i}${ext}`);
		if (!linkedPaths.has(candidate) && !fs.existsSync(containedRepoPath(dir, syncBase, candidate))) return candidate;
	}
	return join(`${base}-${crypto.randomBytes(4).toString('hex')}${ext}`);
}

async function checkIgnored(dir, paths, options) {
	// Git echoes matching inputs verbatim with NUL separators in stdin mode.
	const input = paths.map((gitPath) => './' + gitPath + '\0').join('');
	return new Promise((resolve, reject) => {
		let stdinError;
		const child = execFile('git', ['check-ignore', '--stdin', '-z'], { ...options, cwd: dir, killSignal: 'SIGKILL' }, (error, stdout) => {
			if (error && error.code !== 1) return reject(error);
			if (stdinError) return reject(stdinError);
			resolve(new Set(stdout.split('\0').filter(Boolean).map((name) => name.slice(2))));
		});
		child.stdin.on('error', (error) => { stdinError = error; });
		child.stdin.end(input);
	});
}

async function pushToGit(git, dir, syncBase, gitRepo, hostId, token, summary, checkIgnoredPaths) {
	const pending = [];
	const batch = new Map();
	const writeBatch = async () => {
		if (!batch.size) return;
		const entries = [...batch.values()];
		const ignored = await checkIgnoredPaths(entries.map(({ gitPath }) => gitPath));
		for (const { Model, type, item, source, relPath, gitPath } of entries) {
			if (ignored.has(gitPath)) {
				recordConflict(summary, type, relPath, 'Git ignored the export path');
				continue;
			}
			const absPath = containedRepoPath(dir, syncBase, relPath);
			const raw = fs.existsSync(absPath) ? fs.readFileSync(absPath, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }) : null;
			if ((raw === null ? null : fileSha(raw)) !== (source?.last_sha ?? null)) {
				recordConflict(summary, type, relPath, 'Git file no longer matches the linked record');
				continue;
			}
			const md = raw === null ? itemToMarkdown(type, item) : linkedMarkdown(type, item, raw);
			if (md === null) {
				recordConflict(summary, type, relPath, 'Cannot export this edit without losing Markdown formatting or frontmatter');
				continue;
			}
			const sha = fileSha(md);
			if (source?.last_sha !== sha) {
				syncLease.getStore()?.assert();
				fs.mkdirSync(path.dirname(absPath), { recursive: true });
				const fd = fs.openSync(containedRepoPath(dir, syncBase, relPath), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW);
				try { fs.writeFileSync(fd, md, 'utf8'); } finally { fs.closeSync(fd); }
			}
			pending.push({ Model, item, relPath, gitPath, sha });
		}
		batch.clear();
	};
	const enabledRepoCount = await GitRepo.countDocuments({ host_id: hostId, project: gitRepo.project, enabled: true });
	const allowLocalOnlyPush = enabledRepoCount <= 1;
	const sources = [
		[Note, 'note', cleanRepoPath(gitRepo.notes_path, 'notes'), {}],
		[Memory, 'memory', cleanRepoPath(gitRepo.memories_path, 'memories'), { 'git_commit.repo_id': { $exists: false } }],
	];
	for (const [Model, type, folder, filter] of sources) {
		const items = await findPushCandidates(Model, gitRepo, hostId, allowLocalOnlyPush, filter);
		if (!allowLocalOnlyPush) summary.skipped += await countLocalOnlyItems(Model, gitRepo, hostId, filter);
		for (const item of items) {
			const source = item.git_source;
			if (source?.repo_id && !source.pending_sha && !isLocalChangeNewer(item)) {
				summary.skipped++;
				continue;
			}
			const selectPath = () => source?.file_path || resolveNonCollidingPath(dir, syncBase, folder + '/' + safeFileName(item.title) + '.md', summary.linked_paths);
			let relPath = selectPath();
			// Let the filesystem settle naming collisions, including on case-insensitive volumes.
			if (batch.has(relPath.normalize('NFC').toLowerCase())) {
				await writeBatch();
				relPath = selectPath();
			}
			if (summary.conflict_paths.has(relPath)) {
				summary.skipped++;
				continue;
			}
			cleanRepoPath(relPath);
			const gitPath = gitRelativePath(syncBase, relPath);
			batch.set(relPath.normalize('NFC').toLowerCase(), { Model, type, item, source, relPath, gitPath });
			if (batch.size === GIT_IGNORE_BATCH_SIZE) await writeBatch();
		}
	}
	await writeBatch();

	if (!pending.length) return;
	await git.addConfig('user.email', 'sync@streamient.com');
	await git.addConfig('user.name', 'Streamient Sync');
	const pathspecFile = path.join(dir, '.git', 'streamient-' + crypto.randomUUID());
	try {
		fs.writeFileSync(pathspecFile, pending.map(({ gitPath }) => gitPath + '\0').join(''), { flag: 'wx' });
		const pathspec = [`--pathspec-from-file=${pathspecFile}`, '--pathspec-file-nul'];
		await git.raw(['--literal-pathspecs', 'add', ...pathspec]);
		const staged = await git.raw(['diff', '--cached', '--name-only', '-z']);
		if (staged) await git.raw(['--literal-pathspecs', 'commit', '--only', '-m', `Streamient sync ${new Date().toISOString()}`, ...pathspec]);

		// Publish each intent before Git can receive the commit. A failed reservation stops the whole push.
		const commit = (await git.raw(['rev-parse', 'HEAD'])).trim();
		for (const entry of pending) {
			const { Model, item, relPath, sha } = entry;
			const prior = item.git_source;
			const guard = { ...importVersionGuard(item, hostId), project: gitRepo.project, in_trash: { $ne: true }, 'git_source.repo_id': prior?.repo_id ?? null, 'git_source.file_path': prior?.file_path ?? null };
			entry.intent = { ...prior, repo_id: gitRepo._id, file_path: relPath, pending_sha: sha, pending_version: item.updatedAt, pending_commit: commit };
			const reserved = await syncMutation((session) => Model.updateOne(guard, { $set: { git_source: entry.intent } }, { timestamps: false, session }));
			if (reserved.matchedCount !== 1) throw new Error('Record changed before Git export. Retry sync.');
		}
		if (staged) {
			syncLease.getStore()?.assert();
			await git.push(repoAuthUrl(gitRepo, token), `HEAD:refs/heads/${gitRepo.branch || 'main'}`);
		}
	} finally {
		fs.rmSync(pathspecFile, { force: true });
	}
	for (const { Model, item, intent } of pending) await finishGitExport(Model, item._id, hostId, intent, summary);
}

// An interrupted first push may still be absent, or it may have landed and then been deleted.
async function wasPushed(git, source, summary) {
	summary.commits ??= new Set((await git.raw(['rev-list', 'HEAD'])).trim().split('\n'));
	return summary.commits.has(source.pending_commit);
}

async function finishGitExport(Model, id, hostId, source, summary) {
	const { pending_sha: sha, pending_version: updatedAt, pending_commit: commit, ...baseline } = source;
	const guard = { _id: id, host_id: hostId, in_trash: { $ne: true }, 'git_source.repo_id': source.repo_id, 'git_source.file_path': source.file_path, 'git_source.pending_commit': commit, 'git_source.pending_sha': sha };
	baseline.last_sha = sha;
	baseline.synced_version = updatedAt;
	const git_source = { ...baseline, last_synced_at: new Date(), origin: 'push' };
	const applied = await syncMutation((session) => Model.findOneAndUpdate({ ...guard, updatedAt }, { $set: { git_source } }, { timestamps: false, session }));
	if (applied) {
		if (summary) summary.exported_files++;
	} else {
		// Keep edits made while pushing dirty, using exactly the version represented in Git.
		const linked = await syncMutation((session) => Model.findOneAndUpdate(guard, { $set: { git_source: baseline } }, { timestamps: false, session }));
		if (!linked) throw new Error('Git export mapping changed. Retry sync.');
	}
}

async function findPushCandidates(Model, gitRepo, hostId, allowLocalOnlyPush, extraQuery = {}) {
	const localOnlyFilter = {
		$or: [
			{ 'git_source.repo_id': { $exists: false } },
			{ 'git_source.repo_id': null },
		],
	};
	const repoLinkedFilter = { 'git_source.repo_id': gitRepo._id };
	const linkFilters = allowLocalOnlyPush ? [repoLinkedFilter, localOnlyFilter] : [repoLinkedFilter];
	return Model.find({
		host_id: hostId,
		project: gitRepo.project,
		in_trash: { $ne: true },
		...extraQuery,
		$or: linkFilters,
	}).lean();
}

async function countLocalOnlyItems(Model, gitRepo, hostId, extraQuery = {}) {
	return Model.countDocuments({
		host_id: hostId,
		project: gitRepo.project,
		in_trash: { $ne: true },
		...extraQuery,
		$or: [
			{ 'git_source.repo_id': { $exists: false } },
			{ 'git_source.repo_id': null },
		],
	});
}

async function importCommits(git, gitRepo, userId, hostId, summary) {
	const [head, headDate] = (await git.raw(['show', '-s', '--format=%H%x1f%cI', 'HEAD'])).trim().split('\x1f');
	const previous = gitRepo.last_commit_sha;
	if (previous === head) return;
	let hasAncestor = false;
	if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previous || '')) {
		try { hasAncestor = (await git.raw(['merge-base', previous, head])).trim() === previous; }
		catch { syncLease.getStore()?.assert(); }
	}
	// A rewrite can invalidate the cursor. Reuse the history window and deduplicate by SHA.
	const since = new Date(Math.max(0, Date.now() - (gitRepo.commit_history_days || 90) * 86400000));
	const revisions = hasAncestor ? [`${previous}..${head}`] : [`--since-as-filter=${since.toISOString()}`, head];
	const raw = await git.raw(['log', '--reverse', '--topo-order', '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s', ...revisions]);
	const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);

	for (const line of lines) {
		const parts = line.split('\x1f');
		if (parts.length < 9) {
			summary.skipped++;
			continue;
		}

		const commit = {
			sha: parts[0],
			short_sha: parts[1],
			author_name: parts[2],
			author_email: parts[3],
			authored_at: new Date(parts[4]),
			committer_name: parts[5],
			committer_email: parts[6],
			committed_at: new Date(parts[7]),
			subject: parts.slice(8).join(' '),
		};

		const existing = await Memory.findOne({
			host_id: hostId,
			'git_commit.repo_id': gitRepo._id,
			'git_commit.sha': commit.sha,
		}).lean();
		if (existing) {
			summary.skipped++;
			continue;
		}

		const [message, files] = await Promise.all([
			git.raw(['show', '-s', '--format=%B', commit.sha]),
			git.raw(['show', '--name-status', '--format=', '--no-renames', commit.sha]),
		]);
		const changedFiles = parseNameStatus(files);
		const repoTag = slugTag(gitRepo.name || gitRepo.repo_url);
		const branchTag = slugTag(gitRepo.branch || 'main');
		const tags = ['git-sync', 'git-commit'];
		if (repoTag) tags.push(`git-repo-${repoTag}`);
		if (branchTag) tags.push(`git-branch-${branchTag}`);

		const gate = await acquireProjectWrite(hostId, gitRepo.project, { withOwnership: syncMutation });
		try {
			const imported = new Date();
			const version = commit.committed_at > imported ? imported : commit.committed_at;
			await gate.publish((session) => Memory.create([{
				title: `Commit ${commit.short_sha}: ${commit.subject || '(no subject)'}`,
				content: commitMemoryContent(commit, message, changedFiles, gitRepo),
				tags,
				source: 'git-sync',
				project: gitRepo.project,
				owner: userId,
				host_id: hostId,
				git_imported_at: imported,
				createdAt: version,
				updatedAt: version,
				git_commit: {
					repo_id: gitRepo._id,
					sha: commit.sha,
					short_sha: commit.short_sha,
					branch: gitRepo.branch || 'main',
					author_name: commit.author_name,
					author_email: commit.author_email,
					authored_at: commit.authored_at,
					committer_name: commit.committer_name,
					committer_email: commit.committer_email,
					committed_at: commit.committed_at,
					files: changedFiles,
				},
			}], { session }));
			summary.imported_commits++;
		} finally {
			await gate.release();
		}
	}

	gitRepo.last_commit_synced_at = new Date(headDate);
	gitRepo.last_commit_sha = head;
}

function parseNameStatus(value) {
	return value
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [status, ...pathParts] = line.split(/\s+/);
			return { status, path: pathParts.join(' ') };
		})
		.filter((file) => file.status && file.path);
}

function commitMemoryContent(commit, message, files, gitRepo) {
	const changedFiles = files.length
		? files.map((file) => `- ${file.status}\t${file.path}`).join('\n')
		: '- No changed files reported';
	return [
		`Repository: ${gitRepo.name || gitRepo.repo_url}`,
		`Branch: ${gitRepo.branch || 'main'}`,
		`Commit: ${commit.sha}`,
		`Author: ${commit.author_name} <${commit.author_email}>`,
		`Authored: ${commit.authored_at.toISOString()}`,
		`Committer: ${commit.committer_name} <${commit.committer_email}>`,
		`Committed: ${commit.committed_at.toISOString()}`,
		'',
		'Message:',
		(message || '').trim() || commit.subject || '(no message)',
		'',
		'Changed files:',
		changedFiles,
	].join('\n');
}

async function findMarkdownFiles(git, dir, syncBase) {
	containedRepoPath(dir, syncBase);
	const prefix = syncBase ? syncBase + '/' : '';
	const output = await git.raw(['--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', 'HEAD', '--', ...(syncBase ? [syncBase] : [])]);
	const paths = [];
	for (const entry of output.split('\0')) {
		if (!entry) continue;
		const [mode, objectType] = entry.split(' ', 2);
		const filePath = entry.slice(entry.indexOf('\t') + 1);
		if (!filePath.startsWith(prefix)) continue;
		const relPath = filePath.slice(prefix.length);
		const components = relPath.split('/');
		if (components.slice(0, -1).some((part) => part.startsWith('.'))) continue;
		if (mode === '120000') throw new Error('Unsafe Git repository symlink');
		if (objectType === 'blob' && relPath.endsWith('.md') && !components.at(-1).startsWith('.')) paths.push(relPath);
	}
	return paths;
}

// ── Scheduled sync runner ──

export async function runScheduledSync() {
	const now = new Date();
	const repos = await GitRepo.find({ enabled: true }).lean();
	const access = new Map();
	const summary = {
		checked: repos.length,
		due: 0,
		synced: 0,
		failed: 0,
	};

	for (const repo of repos) {
		const intervalMs = (repo.sync_interval || 10) * 60 * 1000;
		const lastSync = repo.last_synced_at ? new Date(repo.last_synced_at).getTime() : 0;
		if (now.getTime() - lastSync < intervalMs) continue;
		try {
			if (config.isHosted) {
				if (!access.has(repo.host_id)) {
					const tenant = await Tenant.findOne({ host_id: repo.host_id, is_active: true, 'deletion.requested_at': null }).select('owner plan').populate('owner', 'subscription_status trial_source trial_ends_at').lean();
					access.set(repo.host_id, tenant && hasProFeatureAccess(tenant.owner, tenant.plan, true, now));
				}
				if (!access.get(repo.host_id)) continue;
			}
			summary.due++;
			await syncRepo(repo._id.toString(), repo.owner.toString(), repo.host_id);
			summary.synced++;
		} catch (err) {
			if (err.code === 'git_sync_busy') continue;
			summary.failed++;
			log.error({ err, repo_id: repo._id }, 'Git sync failed');
		}
	}

	return summary;
}

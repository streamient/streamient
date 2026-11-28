import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { acquireTenantWork } from '../modules/tenancy.js';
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
import TurndownService from 'turndown';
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

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
const LOCAL_CHANGE_GRACE_MS = 1000;
const MAX_SYNC_RUNS = 10;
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
	if (!config.isHosted) return { git: (baseDir) => simpleGit({ baseDir, abort: signal }), close: async () => {} };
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
	const notesDir = (gitRepo.notes_path || 'notes').replace(/^\/|\/$/g, '');
	const memoriesDir = (gitRepo.memories_path || 'memories').replace(/^\/|\/$/g, '');
	const relative = filePath.replace(/\\/g, '/');
	if (relative.startsWith(`${memoriesDir}/`)) return 'memory';
	if (relative.startsWith(`${notesDir}/`)) return 'note';
	return 'note'; // default for root-level .md files
}

function parseMarkdownFile(content) {
	const { data: frontmatter, content: body } = matter(content, {});
	return {
		title: frontmatter.title || '',
		tags: Array.isArray(frontmatter.tags) ? frontmatter.tags : [],
		type: frontmatter.type || '', // 'note' | 'memory' — overrides directory mapping
		body: body.trim(),
	};
}

function noteToMarkdown(note) {
	const fm = { title: note.title };
	if (note.tags?.length) fm.tags = note.tags;
	fm.type = 'note';
	const md = turndown.turndown(note.content || '');
	return matter.stringify(md, fm);
}

function memoryToMarkdown(mem) {
	const fm = { title: mem.title };
	if (mem.tags?.length) fm.tags = mem.tags;
	fm.type = 'memory';
	return matter.stringify(mem.content || '', fm);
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
	return updatedAt > lastSyncedAt + LOCAL_CHANGE_GRACE_MS;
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
	return candidate.replace(/\/$/, '');
}

function cleanSyncBase(value) {
	return value === '/' || !value ? '' : cleanRepoPath(value);
}

function validateRepoPaths(data) {
	if (data.sync_path !== undefined) cleanSyncBase(data.sync_path);
	if (data.notes_path !== undefined) cleanRepoPath(data.notes_path, 'notes');
	if (data.memories_path !== undefined) cleanRepoPath(data.memories_path, 'memories');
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
	return (value || 'Untitled').replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);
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

function timestampsDiffer(left, right) {
	const leftDate = validDateOrNull(left);
	const rightDate = validDateOrNull(right);
	if (!leftDate || !rightDate) return true;
	return Math.abs(leftDate.getTime() - rightDate.getTime()) > 1000;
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

async function normalizeImportedTimestamps(Model, doc, dates, { includeCreatedAt = false, guard } = {}) {
	const createdAt = validDateOrNull(dates?.createdAt);
	const updatedAt = validDateOrNull(dates?.updatedAt);
	const $set = {};
	if (updatedAt && timestampsDiffer(doc.updatedAt, updatedAt)) $set.updatedAt = updatedAt;
	if (includeCreatedAt && createdAt && timestampsDiffer(doc.createdAt, createdAt)) $set.createdAt = createdAt;
	if (Object.keys($set).length === 0) return true;

	const filter = guard ? { ...guard, _id: doc._id } : { _id: doc._id };
	const result = await syncMutation((session) => Model.findOneAndUpdate(filter, { $set }, { timestamps: false, overwriteImmutable: includeCreatedAt, session }));
	return Boolean(result);
}

function commitDates(commitDate) {
	return { createdAt: commitDate, updatedAt: commitDate };
}

function sameStringList(left = [], right = []) {
	if (left.length !== right.length) return false;
	return left.every((value, index) => value === right[index]);
}

function importedTags(parsed) {
	return parsed.tags?.length ? parsed.tags : ['git-sync'];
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

export async function createGitRepo(userId, hostId, data, ctx = {}) {
	validateRepoPaths(data);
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
				sync_interval: data.sync_interval || 10,
				enabled: data.enabled !== false,
				sync_mode: data.sync_mode === 'read_write' ? 'read_write' : 'read_only',
				notes_path: data.notes_path || 'notes',
				memories_path: data.memories_path || 'memories',
				sync_path: data.sync_path || '/',
				trash_on_delete: data.trash_on_delete !== false,
				commit_sync_enabled: data.commit_sync_enabled !== false,
				commit_history_days: data.commit_history_days || 90,
			};
			if (session) return (await GitRepo.create([payload], { session }))[0];
			return GitRepo.create(payload);
		});
	} finally {
		await release();
	}
	audit.log({ action: 'create', resource: 'git_repo', resource_id: repo._id.toString(), user_id: userId, host_id: hostId, ...ctx });
	return repo;
}

export async function listGitRepos(hostId, projectId) {
	const query = { host_id: hostId };
	if (projectId) query.project = projectId;
	const repos = await GitRepo.find(query).sort({ createdAt: -1 }).lean();
	return repos.map((r) => ({ ...r, auth_token: r.auth_token ? '••••••••' : '' }));
}

export async function getGitRepo(hostId, repoId) {
	const repo = await GitRepo.findOne({ _id: repoId, host_id: hostId }).lean();
	if (repo) repo.auth_token = repo.auth_token ? '••••••••' : '';
	return repo;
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

export async function updateGitRepo(hostId, repoId, data, ctx = {}) {
	validateRepoPaths(data);
	if (config.isHosted && data.repo_url !== undefined) validatePublicUrl(data.repo_url);
	if (['sync_path', 'notes_path', 'memories_path'].some((field) => data[field] !== undefined)) {
		const existing = await GitRepo.findOne({ _id: repoId, host_id: hostId }).lean();
		if (!existing) return null;
		const config = { ...existing, ...data };
		const dir = repoDir(hostId, repoId);
		const base = cleanSyncBase(config.sync_path);
		containedRepoPath(dir, base);
		containedRepoPath(dir, base, cleanRepoPath(config.notes_path, 'notes'));
		containedRepoPath(dir, base, cleanRepoPath(config.memories_path, 'memories'));
	}
	const update = {};
	if (data.name !== undefined) update.name = data.name;
	if (data.repo_url !== undefined) update.repo_url = data.repo_url;
	if (data.branch !== undefined) update.branch = data.branch;
	if (data.auth_token !== undefined) update.auth_token = data.auth_token ? encrypt(data.auth_token) : '';
	if (data.sync_interval !== undefined) update.sync_interval = data.sync_interval;
	if (data.enabled !== undefined) update.enabled = data.enabled;
	if (data.sync_mode !== undefined) update.sync_mode = data.sync_mode;
	if (data.notes_path !== undefined) update.notes_path = data.notes_path;
	if (data.memories_path !== undefined) update.memories_path = data.memories_path;
	if (data.sync_path !== undefined) update.sync_path = data.sync_path;
	if (data.trash_on_delete !== undefined) update.trash_on_delete = data.trash_on_delete;
	if (data.commit_sync_enabled !== undefined) update.commit_sync_enabled = data.commit_sync_enabled;
	if (data.commit_history_days !== undefined) update.commit_history_days = data.commit_history_days;

	const repo = await GitRepo.findOneAndUpdate(
		{ _id: repoId, host_id: hostId },
		{ $set: update },
		{ returnDocument: 'after' },
	);
	if (repo) {
		audit.log({ action: 'update', resource: 'git_repo', resource_id: repoId, host_id: hostId, ...ctx });
	}
	return repo ? { ...repo, auth_token: repo.auth_token ? '••••••••' : '' } : null;
}

export async function deleteGitRepo(hostId, repoId, ctx = {}) {
	const repo = await GitRepo.findOneAndDelete({ _id: repoId, host_id: hostId });
	if (repo) {
		// Cleanup working directory
		const dir = repoDir(hostId, repoId);
		fs.rm(dir, { recursive: true, force: true }, () => {});
		if (mongoose.connection.readyState === 1) await GitSyncLog.deleteMany({ host_id: hostId, repo: repo._id });
		audit.log({ action: 'delete', resource: 'git_repo', resource_id: repoId, host_id: hostId, ...ctx });
	}
	return repo;
}

// ── Sync ──

async function prepareSyncRepo(repoId, userId, hostId, ctx = { channel: 'api' }) {
	const gitRepoDoc = await queryForSave(GitRepo.findOne({ _id: repoId, host_id: hostId }));
	if (!gitRepoDoc) throw new Error('Git repo not found');
	if (!gitRepoDoc.enabled) throw new Error('Git sync is disabled for this repo');
	validateRepoPaths(gitRepoDoc);
	await requireActiveProject(hostId, gitRepoDoc.project);

	const lock = ctx.skip_lock ? null : await getMongoCoordinator().acquireLock(`git-sync:${repoId}`, { ttlMs: 600000 });
	if (!ctx.skip_lock && !lock) throw Object.assign(new Error('Sync already in progress'), { code: 'git_sync_busy' });
	const lease = lock ? maintainGitSyncLock(lock) : null;

	try {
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
		const git = transport.git();
		if (!fs.existsSync(path.join(dir, '.git'))) {
			await logSyncEvent(gitRepoDoc, 'info', 'Cloning repository', { branch });
			fs.mkdirSync(dir, { recursive: true });
			await git.clone(repoAuthUrl(gitRepoDoc, token), dir, ['--branch', branch]);
			const localGit = transport.git(dir);
			await localGit.remote(['set-url', 'origin', gitRepoDoc.repo_url]);
		} else {
			await logSyncEvent(gitRepoDoc, 'info', 'Fetching repository updates', { branch });
			const localGit = transport.git(dir);
			await localGit.remote(['set-url', 'origin', gitRepoDoc.repo_url]);
			await localGit.fetch(repoAuthUrl(gitRepoDoc, token), branch);
			await localGit.reset(['--hard', 'FETCH_HEAD']);
		}

		const localGit = transport.git(dir);
		await localGit.checkout(branch).catch(() => {});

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
			await pushToGit(localGit, dir, syncBase, gitRepoDoc, userId, hostId, token, summary);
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

		emitToTenant(hostId, 'counts:refresh');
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
	}
	} finally { await transport?.close(); if (lease) await fs.promises.rm(dir, { recursive: true, force: true }); await releaseAccountWork(); }
}

async function pullFromGit(git, dir, syncBase, gitRepo, userId, hostId, ctx, summary) {
	const mdFiles = findMarkdownFiles(dir, syncBase);
	const query = { host_id: hostId, 'git_source.repo_id': gitRepo._id };
	const [notes, memories] = await Promise.all([Note.find(query).lean(), Memory.find(query).lean()]);
	for (const item of [...notes, ...memories]) if (item.git_source?.file_path) containedRepoPath(dir, syncBase, item.git_source.file_path);
	// Only items the trash pass would touch count; already-trashed or commit-linked items never trigger the guard.
	const liveNotes = notes.filter((item) => !item.in_trash);
	const liveMemories = memories.filter((item) => !item.in_trash && item.git_commit?.repo_id == null);
	if (!mdFiles.length && (liveNotes.length || liveMemories.length)) {
		for (const item of liveNotes) recordConflict(summary, 'note', item.git_source?.file_path, 'Git tree contains no Markdown files; deletion skipped to protect linked items');
		for (const item of liveMemories) recordConflict(summary, 'memory', item.git_source?.file_path, 'Git tree contains no Markdown files; deletion skipped to protect linked items');
		return;
	}
	const notesByPath = new Map(notes.map((item) => [item.git_source?.file_path, item]));
	const memoriesByPath = new Map(memories.map((item) => [item.git_source?.file_path, item]));
	const datesByPath = mdFiles.length ? await getFileGitDates(git, syncBase, mdFiles) : new Map();
	const activeFilePaths = new Set(mdFiles);

	for (const relPath of mdFiles) {
		const absPath = containedRepoPath(dir, syncBase, relPath);
		const fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		let raw;
		try { raw = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
		const sha = fileSha(raw);
		const parsed = parseMarkdownFile(raw);
		const tags = importedTags(parsed);

		const type = parsed.type || resolveType(relPath, gitRepo);

		const title = parsed.title || path.basename(relPath, '.md');

		const existingNote = notesByPath.get(relPath);
		const existingMemory = memoriesByPath.get(relPath);
		const existing = existingNote || existingMemory;
		const fileDates = datesByPath.get(relPath);

		if (existing && existing.git_source?.last_sha === sha) {
			if (!isLocalChangeNewer(existing) || importedContentMatchesGit(existing, existingNote ? 'note' : 'memory', parsed, title)) {
				const applied = await normalizeImportedTimestamps(existingNote ? Note : Memory, existing, fileDates, { includeCreatedAt: existing.git_source?.origin === 'import', guard: importVersionGuard(existing, hostId) });
				if (!applied) recordConflict(summary, existingNote ? 'note' : 'memory', relPath, 'Changed locally while syncing');
			}
			continue; // No change
		}

		if (existing) {
			if (isLocalChangeNewer(existing)) {
				recordConflict(summary, existingNote ? 'note' : 'memory', relPath, 'Both Git and Streamient changed since the last sync');
				continue;
			}
		}

		const now = new Date();

		if (type === 'memory') {
			if (existingMemory) {
				const update = {
					title,
					content: parsed.body,
					tags,
					'git_source.last_sha': sha,
					'git_source.last_synced_at': now,
					'git_source.origin': 'import',
					updatedAt: fileDates.updatedAt,
					is_indexed: false,
				};
				const overwriteImmutable = existingMemory.git_source?.origin === 'import';
				if (overwriteImmutable) update.createdAt = fileDates.createdAt;
				const applied = await syncMutation((session) => Memory.findOneAndUpdate(importVersionGuard(existingMemory, hostId), {
					$set: update,
				}, { timestamps: false, overwriteImmutable, session }));
				if (!applied) { recordConflict(summary, 'memory', relPath, 'Changed locally while syncing'); continue; }
				summary.imported_files++;
			} else {
				const gate = await acquireProjectWrite(hostId, gitRepo.project, { withOwnership: syncMutation });
				try {
					await gate.publish((session) => Memory.create([{
						title,
						content: parsed.body,
						tags,
						project: gitRepo.project,
						owner: userId,
						host_id: hostId,
						git_source: { repo_id: gitRepo._id, file_path: relPath, last_sha: sha, last_synced_at: now, origin: 'import' },
						createdAt: fileDates.createdAt,
						updatedAt: fileDates.updatedAt,
					}], { session }));
					summary.imported_files++;
				} finally {
					await gate.release();
				}
			}
		} else {
			const html = marked.parse(parsed.body);
			const text = striptags(html);
			if (existingNote) {
				const update = {
					title,
					content: html,
					text_content: text,
					tags,
					'git_source.last_sha': sha,
					'git_source.last_synced_at': now,
					'git_source.origin': 'import',
					updatedAt: fileDates.updatedAt,
					is_indexed: false,
				};
				const overwriteImmutable = existingNote.git_source?.origin === 'import';
				if (overwriteImmutable) update.createdAt = fileDates.createdAt;
				const applied = await syncMutation((session) => Note.findOneAndUpdate(importVersionGuard(existingNote, hostId), {
					$set: update,
				}, { timestamps: false, overwriteImmutable, session }));
				if (!applied) { recordConflict(summary, 'note', relPath, 'Changed locally while syncing'); continue; }
				summary.imported_files++;
			} else {
				const gate = await acquireProjectWrite(hostId, gitRepo.project, { withOwnership: syncMutation });
				try {
					await gate.publish((session) => Note.create([{
						title,
						content: html,
						text_content: text,
						tags,
						project: gitRepo.project,
						owner: userId,
						host_id: hostId,
						git_source: { repo_id: gitRepo._id, file_path: relPath, last_sha: sha, last_synced_at: now, origin: 'import' },
						createdAt: fileDates.createdAt,
						updatedAt: fileDates.updatedAt,
					}], { session }));
					summary.imported_files++;
				} finally {
					await gate.release();
				}
			}
		}
	}

	await trashDeletedGitItems(gitRepo, hostId, activeFilePaths, summary, notes, memories);
}

async function trashDeletedGitItems(gitRepo, hostId, activeFilePaths, summary, notes, memories) {
	for (const note of notes) {
		const filePath = note.git_source?.file_path;
		if (note.in_trash || !filePath || activeFilePaths.has(filePath)) continue;
		if (isLocalChangeNewer(note)) {
			recordConflict(summary, 'note', filePath, 'Git deleted the file but Streamient has newer local edits');
			continue;
		}
		if (!gitRepo.trash_on_delete) {
			summary.skipped++;
			continue;
		}
		const trashed = await syncMutation((session) => Note.findOneAndUpdate({ _id: note._id, host_id: hostId, in_trash: { $ne: true }, updatedAt: note.updatedAt }, {
			$set: { in_trash: true, trashed_at: new Date(), is_indexed: false },
		}, { session }));
		if (!trashed) { recordConflict(summary, 'note', filePath, 'Changed locally while syncing'); continue; }
		summary.trashed_items++;
	}

	for (const memory of memories) {
		const filePath = memory.git_source?.file_path;
		if (memory.in_trash || memory.git_commit?.repo_id != null || !filePath || activeFilePaths.has(filePath)) continue;
		if (isLocalChangeNewer(memory)) {
			recordConflict(summary, 'memory', filePath, 'Git deleted the file but Streamient has newer local edits');
			continue;
		}
		if (!gitRepo.trash_on_delete) {
			summary.skipped++;
			continue;
		}
		const trashed = await syncMutation((session) => Memory.findOneAndUpdate({ _id: memory._id, host_id: hostId, in_trash: { $ne: true }, updatedAt: memory.updatedAt }, {
			$set: { in_trash: true, trashed_at: new Date(), is_indexed: false },
		}, { session }));
		if (!trashed) { recordConflict(summary, 'memory', filePath, 'Changed locally while syncing'); continue; }
		summary.trashed_items++;
	}
}

// Ensure a brand-new item never clobbers an existing repo file: if the target path is
// already taken (by a pre-existing repo file or another item written this run), pick the
// next free `name-N.md`. Import runs before push, so the clone reflects the remote here.
function resolveNonCollidingPath(dir, syncBase, relPath) {
	if (!fs.existsSync(containedRepoPath(dir, syncBase, relPath))) return relPath;
	const dirName = path.dirname(relPath);
	const ext = path.extname(relPath);
	const base = path.basename(relPath, ext);
	const join = (name) => path.join(dirName, name).split(path.sep).join('/');
	for (let i = 2; i < 1000; i++) {
		const candidate = join(`${base}-${i}${ext}`);
		if (!fs.existsSync(containedRepoPath(dir, syncBase, candidate))) return candidate;
	}
	return join(`${base}-${crypto.randomBytes(4).toString('hex')}${ext}`);
}

async function pushToGit(git, dir, syncBase, gitRepo, userId, hostId, token, summary) {
	const notesDir = cleanRepoPath(gitRepo.notes_path, 'notes');
	const memoriesDir = cleanRepoPath(gitRepo.memories_path, 'memories');
	let hasChanges = false;
	const pendingUpdates = [];
	const enabledRepoCount = await GitRepo.countDocuments({ host_id: hostId, project: gitRepo.project, enabled: true });
	const allowLocalOnlyPush = enabledRepoCount <= 1;

	const notesToPush = await findPushCandidates(Note, gitRepo, hostId, allowLocalOnlyPush);
	const skippedLocalNotes = allowLocalOnlyPush ? 0 : await countLocalOnlyItems(Note, gitRepo, hostId);
	summary.skipped += skippedLocalNotes;

	for (const note of notesToPush) {
		const repoLinked = !!note.git_source?.repo_id;
		if (repoLinked && !isLocalChangeNewer(note)) {
			summary.skipped++;
			continue;
		}
		const md = noteToMarkdown(note);
		const sha = fileSha(md);

		let relPath = note.git_source?.file_path;
		const isNewPath = !relPath;
		if (!relPath) {
			relPath = `${notesDir}/${safeFileName(note.title)}.md`;
		}
		if (summary.conflict_paths.has(relPath)) {
			summary.skipped++;
			continue;
		}

		let absPath = containedRepoPath(dir, syncBase, relPath);

		if (note.git_source?.last_sha === sha && fs.existsSync(absPath)) {
			summary.skipped++;
			continue;
		}

		if (isNewPath) {
			relPath = resolveNonCollidingPath(dir, syncBase, relPath);
			absPath = containedRepoPath(dir, syncBase, relPath);
		}

		syncLease.getStore()?.assert();
		fs.mkdirSync(path.dirname(absPath), { recursive: true });
		const fd = fs.openSync(containedRepoPath(dir, syncBase, relPath), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW);
		try { fs.writeFileSync(fd, md, 'utf8'); } finally { fs.closeSync(fd); }

		pendingUpdates.push({ model: 'Note', id: note._id, relPath, sha, updatedAt: note.updatedAt });
		hasChanges = true;
	}

	const memoriesToPush = await findPushCandidates(Memory, gitRepo, hostId, allowLocalOnlyPush, {
		'git_commit.repo_id': { $exists: false },
	});
	const skippedLocalMemories = allowLocalOnlyPush ? 0 : await countLocalOnlyItems(Memory, gitRepo, hostId, {
		'git_commit.repo_id': { $exists: false },
	});
	summary.skipped += skippedLocalMemories;

	for (const mem of memoriesToPush) {
		const repoLinked = !!mem.git_source?.repo_id;
		if (repoLinked && !isLocalChangeNewer(mem)) {
			summary.skipped++;
			continue;
		}
		const md = memoryToMarkdown(mem);
		const sha = fileSha(md);

		let relPath = mem.git_source?.file_path;
		const isNewPath = !relPath;
		if (!relPath) {
			relPath = `${memoriesDir}/${safeFileName(mem.title)}.md`;
		}
		if (summary.conflict_paths.has(relPath)) {
			summary.skipped++;
			continue;
		}

		let absPath = containedRepoPath(dir, syncBase, relPath);

		if (mem.git_source?.last_sha === sha && fs.existsSync(absPath)) {
			summary.skipped++;
			continue;
		}

		if (isNewPath) {
			relPath = resolveNonCollidingPath(dir, syncBase, relPath);
			absPath = containedRepoPath(dir, syncBase, relPath);
		}

		syncLease.getStore()?.assert();
		fs.mkdirSync(path.dirname(absPath), { recursive: true });
		const fd = fs.openSync(containedRepoPath(dir, syncBase, relPath), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW);
		try { fs.writeFileSync(fd, md, 'utf8'); } finally { fs.closeSync(fd); }

		pendingUpdates.push({ model: 'Memory', id: mem._id, relPath, sha, updatedAt: mem.updatedAt });
		hasChanges = true;
	}

	if (hasChanges) {
		const localGit = git;
		await localGit.addConfig('user.email', 'sync@streamient.com');
		await localGit.addConfig('user.name', 'Streamient Sync');
		await localGit.add('.');
		const status = await localGit.status();
		if (status.files.length > 0) {
			await localGit.commit(`Streamient sync ${new Date().toISOString()}`);
			syncLease.getStore()?.assert();
			await localGit.push(repoAuthUrl(gitRepo, token), gitRepo.branch || 'main');
		}

		const now = new Date();
		for (const upd of pendingUpdates) {
			const Model = upd.model === 'Note' ? Note : Memory;
			// Acknowledge only the version captured before the network push; a concurrent edit keeps the item pending.
			const applied = await syncMutation((session) => Model.findOneAndUpdate(
				{ _id: upd.id, host_id: hostId, updatedAt: upd.updatedAt },
				{
					$set: {
						'git_source.repo_id': gitRepo._id,
						'git_source.file_path': upd.relPath,
						'git_source.last_sha': upd.sha,
						'git_source.last_synced_at': now,
						'git_source.origin': 'push',
					},
				},
				{ timestamps: false, session },
			));
			if (applied) { summary.exported_files++; continue; }
			// A concurrent edit changed the captured version. Retain the repo/path claim without
			// the content acknowledgement so the next sync imports the same file instead of
			// duplicating it, but never clobber a concurrent project move, relink, or trash/delete.
			await syncMutation((session) => Model.findOneAndUpdate(
				{ _id: upd.id, host_id: hostId, project: gitRepo.project, in_trash: { $ne: true }, $or: [{ 'git_source.repo_id': { $exists: false } }, { 'git_source.repo_id': null }, { 'git_source.repo_id': gitRepo._id }] },
				{ $set: { 'git_source.repo_id': gitRepo._id, 'git_source.file_path': upd.relPath } },
				{ timestamps: false, session },
			));
		}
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
	});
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
	const since = gitRepo.last_commit_synced_at
		? new Date(gitRepo.last_commit_synced_at)
		: new Date(Date.now() - (gitRepo.commit_history_days || 90) * 24 * 60 * 60 * 1000);
	const raw = await git.raw([
		'log',
		`--since=${since.toISOString()}`,
		'--reverse',
		'--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s',
	]);
	const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
	let latestCommit = null;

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
			in_trash: { $ne: true },
		});
		if (existing) {
			await normalizeImportedTimestamps(Memory, existing, commitDates(commit.committed_at), { includeCreatedAt: true });
			latestCommit = commit;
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
			await gate.publish((session) => Memory.create([{
				title: `Commit ${commit.short_sha}: ${commit.subject || '(no subject)'}`,
				content: commitMemoryContent(commit, message, changedFiles, gitRepo),
				tags,
				source: 'git-sync',
				project: gitRepo.project,
				owner: userId,
				host_id: hostId,
				createdAt: commit.committed_at,
				updatedAt: commit.committed_at,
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
		latestCommit = commit;
	}

	if (latestCommit) {
		gitRepo.last_commit_synced_at = latestCommit.committed_at;
		gitRepo.last_commit_sha = latestCommit.sha;
	}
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

function findMarkdownFiles(baseDir, syncBase) {
	const results = [];
	const root = containedRepoPath(baseDir, syncBase);
	if (!fs.existsSync(root)) return results;

	function walk(dir, prefix) {
		const entries = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink()) throw new Error('Unsafe Git repository symlink');
			if (entry.name.startsWith('.')) continue;
			const fullPath = containedRepoPath(baseDir, path.relative(baseDir, path.join(dir, entry.name)));
			const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				walk(fullPath, relPath);
			} else if (entry.name.endsWith('.md')) {
				results.push(relPath);
			}
		}
	}

	walk(root, '');
	return results;
}

// ── Scheduled sync runner ──

export async function runScheduledSync() {
	const now = new Date();
	const repos = await GitRepo.find({ enabled: true }).lean();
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
		summary.due++;

		try {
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

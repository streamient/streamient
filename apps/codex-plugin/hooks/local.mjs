import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

export const storePath = join(homedir(), '.config', 'streamient-codex');
export const hash = value => createHash('sha256').update(value).digest('hex');

export function gitRoot(cwd) {
	if (typeof cwd !== 'string' || !isAbsolute(cwd)) return;
	let path = realpathSync(cwd);
	while (true) {
		if (existsSync(join(path, '.git'))) return path;
		const parent = dirname(path);
		if (parent === path) return;
		path = parent;
	}
}

export function privateDirectory(path, create = false) {
	if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || gitRoot(path)) throw new Error('Private directory outside Git required');
	return path;
}

export function readJson(path) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 32768) throw new Error('Private file required');
		const bytes = Buffer.alloc(32769);
		const count = readSync(fd, bytes);
		if (count > 32768) throw new Error('File too large');
		return JSON.parse(bytes.toString('utf8', 0, count));
	} finally {
		closeSync(fd);
	}
}

export function writeJson(path, data) {
	const temporary = `${path}.${randomUUID()}`;
	writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
	try {
		renameSync(temporary, path);
	} catch (error) {
		unlinkSync(temporary);
		throw error;
	}
}

// Contention is fail-open. Lock only the decision, never the search.
export async function withLock(path, action) {
	const lock = `${path}.lock`;
	const fd = openSync(lock, 'wx', 0o600);
	try {
		return await action();
	} finally {
		closeSync(fd);
		unlinkSync(lock);
	}
}

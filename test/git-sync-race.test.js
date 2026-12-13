import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../services/git_sync_service.js', import.meta.url), 'utf8');

function extract(name) {
	const match = new RegExp(`^(?:export )?(?:async )?function(?:\\*)? ${name}\\(`, 'm').exec(source);
	assert.ok(match, `missing function ${name}`);
	const next = /\n(?:export )?(?:async )?function(?:\*)? \w+\(/g;
	next.lastIndex = match.index + match[0].length;
	return source.slice(match.index, next.exec(source)?.index ?? source.length).replace(/^export /, '');
}

function load(names, globals) {
	const context = vm.createContext({ Date, Number, String, Math, Set, Map, Error, Buffer, path, fs, structuredClone, ...globals });
	vm.runInContext(names.map(extract).join('\n'), context);
	return context;
}

function setValue(obj, key, value) {
	const parts = key.split('.');
	let target = obj;
	for (const part of parts.slice(0, -1)) target = target[part] ||= {};
	target[parts.at(-1)] = value;
}

test('Git import does not overwrite a note edited during the git-history await', async () => {
	const row = { _id: 'note', title: 'old', content: 'old', updatedAt: new Date(1000), git_source: { file_path: 'notes/a.md', last_sha: 'old', last_synced_at: new Date(2000), origin: 'import' } };
	const conflicts = [];
	const Note = {
		find: () => ({ select() { return this; }, lean: async () => [structuredClone(row)] }),
		findOneAndUpdate: async (filter, update) => {
			if (filter.updatedAt.getTime() !== row.updatedAt.getTime()) return null;
			for (const [key, value] of Object.entries(update.$set || {})) setValue(row, key, value);
			return row;
		},
	};
	const context = load(['isLocalChangeNewer', 'importVersionGuard', 'hasObsidianSource', 'withoutObsidianSource', 'importedTags', 'pullFromGit'], {
		Note,
		Memory: { find: () => ({ select() { return this; }, lean: async () => [] }) },
		findMarkdownFiles: () => ['notes/a.md'],
		containedRepoPath: (...parts) => path.join(...parts),
		fs: { constants: fs.constants, openSync: () => 1, readFileSync: () => 'remote content', closeSync: () => {} },
		fileSha: () => 'remote-sha',
		parseMarkdownFile: () => ({ type: 'note', title: 'remote', body: 'remote content', tags: [] }),
		getFileGitDates: async () => { row.content = 'new local edit'; row.updatedAt = new Date(9000); return new Map([['notes/a.md', { createdAt: new Date(3000), updatedAt: new Date(3000) }]]); },
		marked: { parse: (text) => text },
		striptags: (text) => text,
		syncMutation: (callback) => callback(undefined),
		trashDeletedGitItems: async () => {},
		recordConflict: (summary, type, relPath, reason) => { summary.conflicts = (summary.conflicts || 0) + 1; conflicts.push({ type, relPath, reason }); },
	});
	const summary = { imported_files: 0, conflicts: 0 };
	await context.pullFromGit({}, '/virtual', '', { _id: 'repo' }, 'user', 'host', {}, summary);
	assert.equal(row.content, 'new local edit');
	assert.equal(row.updatedAt.getTime(), 9000);
	assert.equal(summary.imported_files, 0);
	assert.equal(summary.conflicts, 1);
	assert.equal(conflicts[0].reason, 'Changed locally while syncing');
});

test('Git import does not overwrite a memory edited during the git-history await', async () => {
	const row = { _id: 'memory', title: 'old', content: 'old', updatedAt: new Date(1000), git_source: { file_path: 'memories/a.md', last_sha: 'old', last_synced_at: new Date(2000), origin: 'import' } };
	const Memory = {
		find: () => ({ select() { return this; }, lean: async () => [structuredClone(row)] }),
		findOneAndUpdate: async (filter, update) => {
			if (filter.updatedAt.getTime() !== row.updatedAt.getTime()) return null;
			for (const [key, value] of Object.entries(update.$set || {})) setValue(row, key, value);
			return row;
		},
	};
	const context = load(['isLocalChangeNewer', 'importVersionGuard', 'hasObsidianSource', 'withoutObsidianSource', 'importedTags', 'pullFromGit'], {
		Note: { find: () => ({ select() { return this; }, lean: async () => [] }) },
		Memory,
		findMarkdownFiles: () => ['memories/a.md'],
		containedRepoPath: (...parts) => path.join(...parts),
		fs: { constants: fs.constants, openSync: () => 1, readFileSync: () => 'remote memory', closeSync: () => {} },
		fileSha: () => 'remote-sha',
		parseMarkdownFile: () => ({ type: 'memory', title: 'remote', body: 'remote memory', tags: [] }),
		getFileGitDates: async () => { row.content = 'new local memory edit'; row.updatedAt = new Date(9000); return new Map([['memories/a.md', { createdAt: new Date(3000), updatedAt: new Date(3000) }]]); },
		marked: { parse: (text) => text },
		striptags: (text) => text,
		syncMutation: (callback) => callback(undefined),
		trashDeletedGitItems: async () => {},
		recordConflict: (summary, type, relPath, reason) => { summary.conflicts = (summary.conflicts || 0) + 1; },
	});
	const summary = { imported_files: 0, conflicts: 0 };
	await context.pullFromGit({}, '/virtual', '', { _id: 'repo' }, 'user', 'host', {}, summary);
	assert.equal(row.content, 'new local memory edit');
	assert.equal(row.updatedAt.getTime(), 9000);
	assert.equal(summary.conflicts, 1);
});

test('Git import does not duplicate a note whose path was claimed but whose content is still dirty', async () => {
	const row = { _id: 'note', title: 'Title', content: 'new local B', updatedAt: new Date(9000), git_source: { repo_id: 'repo', file_path: 'notes/Title.md', origin: 'push' } };
	let created = 0;
	const Note = {
		find: () => ({ select() { return this; }, lean: async () => [structuredClone(row)] }),
		create: async () => { created++; return [{}]; },
	};
	const context = load(['isLocalChangeNewer', 'importVersionGuard', 'hasObsidianSource', 'withoutObsidianSource', 'importedTags', 'pullFromGit'], {
		Note,
		Memory: { find: () => ({ select() { return this; }, lean: async () => [] }) },
		findMarkdownFiles: () => ['notes/Title.md'],
		containedRepoPath: (...parts) => path.join(...parts),
		fs: { constants: fs.constants, openSync: () => 1, readFileSync: () => 'snapshot A', closeSync: () => {} },
		fileSha: () => 'old-sha',
		parseMarkdownFile: () => ({ type: 'note', title: 'Title', body: 'snapshot A', tags: [] }),
		getFileGitDates: async () => new Map([['notes/Title.md', { createdAt: new Date(3000), updatedAt: new Date(3000) }]]),
		marked: { parse: (text) => text },
		striptags: (text) => text,
		syncMutation: (callback) => callback(undefined),
		trashDeletedGitItems: async () => {},
		recordConflict: (summary) => { summary.conflicts = (summary.conflicts || 0) + 1; },
	});
	const summary = { imported_files: 0, conflicts: 0 };
	await context.pullFromGit({}, '/virtual', '', { _id: 'repo' }, 'user', 'host', {}, summary);
	assert.equal(created, 0, 'the claimed path matches the existing note instead of duplicating it');
	assert.equal(row.content, 'new local B');
	assert.equal(summary.imported_files, 0);
	assert.equal(summary.conflicts, 1);
});

test('trashDeletedGitItems preserves a note edited after the local-change check', async () => {
	const row = { _id: 'note', updatedAt: new Date(1000), git_source: { repo_id: 'repo', file_path: 'notes/a.md', last_synced_at: new Date(2000) } };
	const Note = {
		find: async () => [row],
		findOneAndUpdate: async () => { row.updatedAt = new Date(9000); return null; },
	};
	const Memory = { find: async () => [] };
	const context = load(['isLocalChangeNewer', 'importVersionGuard', 'hasObsidianSource', 'withoutObsidianSource', 'trashDeletedGitItems'], {
		Note,
		Memory,
		syncMutation: (callback) => callback(undefined),
		recordConflict: (summary) => { summary.conflicts = (summary.conflicts || 0) + 1; },
	});
	const summary = { trashed_items: 0, conflicts: 0, skipped: 0 };
	await context.trashDeletedGitItems({ _id: 'repo', trash_on_delete: true }, 'host', new Set(['still-present.md']), summary, [row], []);
	assert.equal(summary.trashed_items, 0, 'the concurrent edit wins and the note is not trashed');
	assert.equal(summary.conflicts, 1);
	assert.equal(row.in_trash, undefined);
});

test('Git trash removes graph links only for a successful write and uses its transaction', async () => {
	const row = { _id: 'note', updatedAt: new Date(1000), git_source: { file_path: 'note.md', last_synced_at: new Date(2000) } };
	const links = [];
	const session = {};
	const context = load(['isLocalChangeNewer', 'importVersionGuard', 'hasObsidianSource', 'withoutObsidianSource', 'trashDeletedGitItems'], {
		Note: { findOneAndUpdate: async (query, update, options) => {
			assert.equal(options.session, session);
			return query._id === row._id ? row : null;
		} },
		Memory: {},
		syncMutation: (callback) => callback(session),
		removeLinksForItem: async (...args) => links.push(args),
		recordConflict: (summary) => { summary.conflicts++; },
	});
	const summary = { trashed_items: 0, conflicts: 0 };
	await context.trashDeletedGitItems({ trash_on_delete: true }, 'host', new Set(['keep.md']), summary, [row, { ...row, _id: 'concurrent-edit' }], []);
	assert.deepEqual(links, [['host', 'note', session]]);
	assert.equal(summary.trashed_items, 1);
	assert.equal(summary.conflicts, 1);
});

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [target, ...extra] = process.argv.slice(2);
if (!target || extra.length) {
	console.error('Usage: node apps/claude-plugin/pack.mjs <new-marketplace-directory>');
	process.exit(1);
}

const marketplace = resolve(target);
const plugin = join(marketplace, 'plugin');
const codex = join(import.meta.dirname, '..', 'codex-plugin');
mkdirSync(marketplace);
for (const [source, paths] of [
	[import.meta.dirname, ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/claude.mjs', 'setup.mjs', 'README.md']],
	[codex, ['hooks/context.mjs', 'hooks/prompt.mjs', 'hooks/local.mjs', 'hooks/streamient.mjs', 'login.mjs']]
]) {
	for (const path of paths) {
		const destination = join(plugin, path);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(source, path), destination);
	}
}
copyFileSync(join(import.meta.dirname, '../../LICENSE'), join(plugin, 'LICENSE'));

const skillPath = 'skills/streamient-memory/SKILL.md';
const skill = readFileSync(join(codex, skillPath), 'utf8')
	.replace('evidence in Codex,', 'evidence in Claude Code,')
	.replace('Search globally only when the user explicitly requests workspace-wide retrieval.', 'Keep all Streamient lookups project-scoped. Never retry without the project filter.');
mkdirSync(join(plugin, dirname(skillPath)), { recursive: true });
writeFileSync(join(plugin, skillPath), skill + readFileSync(join(import.meta.dirname, 'decision-guidance.md'), 'utf8'));

mkdirSync(join(marketplace, '.claude-plugin'));
writeFileSync(join(marketplace, '.claude-plugin', 'marketplace.json'), JSON.stringify({
	name: 'streamient-local',
	owner: { name: 'Streamient' },
	metadata: { description: 'Install Streamient for Claude Code from a reviewed local build.' },
	plugins: [{ name: 'streamient', source: './plugin' }]
}, null, '\t') + '\n');

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = join(import.meta.dirname, '..');
const atlas = 'a'.repeat(24), beacon = 'b'.repeat(24);
const noteId = '1'.repeat(24), decisionId = 'decision-' + '2'.repeat(24);
const key = 'release-cadence';
const issuer = 'https://app.streamient.com/oauth';
const resource = 'https://mcp.streamient.com/mcp';
const question = 'What was the release cadence decision?';
const revision = new Date(Date.now() - 1000).toISOString();
const noteText = 'Release cadence: check with the release team.';

function grant(exp = Math.floor(Date.now() / 1000) + 300, scope = 'mcp:read') {
	const payload = { iss: issuer, aud: resource, sub: 'synthetic-user', tenantId: 'synthetic-team', client_id: 'fixture', token_use: 'access', scope, exp };
	const access_token = 'e30.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.mock';
	return { clientId: 'fixture', pair: { scope, access_token, token_type: 'Bearer', refresh_token: 'x'.repeat(43) } };
}

const reply = data => ({ jsonrpc: '2.0', id: 1, result: { structuredContent: { data } } });
const current = (project_id, version = 1) => ({
	id: decisionId, project_id, key, version, state: 'active', current: { title: 'Release cadence', content: 'Review weekly.', version, at: revision }
});
const passage = project_id => ({
	id: noteId, project_id, source_passage: {
		field: 'text_content', text: noteText, revision, offset: 0, end_offset: noteText.length, total_chars: noteText.length, clipped_left: false, clipped_right: false
	}
});

async function fixture(t) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), 'streamient claude ')));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const cwd = join(home, 'project with spaces');
	const directory = join(home, '.config', 'streamient-claude');
	const market = join(home, 'local marketplace');
	const cache = join(home, '.claude', 'plugins', 'cache', 'copied plugin');
	mkdirSync(join(cwd, '.git'), { recursive: true });
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	execFileSync(process.execPath, [join(source, 'pack.mjs'), market]);
	mkdirSync(join(cache, '..'), { recursive: true });
	cpSync(join(market, 'plugin'), cache, { recursive: true });
	renameSync(market, join(home, 'disconnected source'));
	const config = { repositories: { [cwd]: { retrieval: true, topicMode: 'derived', defaultProject: 'atlas', projects: { atlas: { id: atlas }, beacon: { id: beacon } } } } };
	const write = (name, data) => writeFileSync(join(directory, name + '.json'), JSON.stringify(data), { mode: 0o600 });
	write('grant', grant());
	write('config', config);
	const module = path => import(pathToFileURL(join(cache, path)));
	const [{ adapt }, { run }] = await Promise.all([module('hooks/claude.mjs'), module('hooks/context.mjs')]);
	const calls = [];
	const destinations = [];
	let handler = ({ name, arguments: args }) => {
		if (name === 'search_knowledge') return { notes: { hits: [passage(args.project_id)] }, memory: { hits: [] } };
		assert.fail('Unexpected MCP call: ' + name);
	};
	const fetcher = (url, options) => {
		destinations.push(url);
		assert.equal(url, resource);
		assert.equal(options.redirect, 'error');
		const { params, method } = JSON.parse(options.body);
		assert.equal(method, 'tools/call');
		assert.ok(['search_knowledge', 'read_note', 'read_memory', 'read_decision'].includes(params.name));
		calls.push(params);
		return Response.json(reply(handler(params)));
	};
	const common = { session_id: 'synthetic-session', cwd, transcript_path: join(home, 'private transcript.jsonl'), permission_mode: 'plan' };
	writeFileSync(common.transcript_path, 'SYNTHETIC TRANSCRIPT SECRET');
	const prompt = (text = question, extra = {}) => ({ ...common, hook_event_name: 'UserPromptSubmit', prompt: text, ...extra });
	const session = (source, extra = {}) => ({ ...common, hook_event_name: 'SessionStart', source, ...extra });
	const submit = (event, client = 'claude') => run(adapt(event), { client, directory, signal: AbortSignal.timeout(500), fetcher });
	const hooks = JSON.parse(readFileSync(join(cache, 'hooks/hooks.json'), 'utf8')).hooks;
	const { command, args } = hooks.UserPromptSubmit[0].hooks[0];
	const invoke = (input, preload) => spawnSync(command, args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', cache)), {
		input, encoding: 'utf8', timeout: 2500,
		env: { PATH: process.env.PATH, HOME: home, ...preload && { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } }
	});
	return { home, cwd, cache, config, calls, destinations, hooks, prompt, session, submit, write, invoke, handle: callback => { handler = callback; } };
}

function context(output, hookEventName = 'UserPromptSubmit') {
	const additionalContext = output?.hookSpecificOutput?.additionalContext;
	assert.equal(typeof additionalContext, 'string');
	assert.deepEqual(output, { hookSpecificOutput: { hookEventName, additionalContext } });
	assert.ok(Buffer.byteLength(additionalContext) <= 600);
	return additionalContext;
}

test('standalone package includes one native skill, shared runtime and no MCP registration', async t => {
	const fx = await fixture(t);
	for (const path of ['hooks/context.mjs', 'hooks/prompt.mjs', 'hooks/local.mjs', 'hooks/streamient.mjs', 'login.mjs']) {
		assert.deepEqual(readFileSync(join(fx.cache, path)), readFileSync(join(source, '../codex-plugin', path)));
	}
	const manifest = JSON.parse(readFileSync(join(fx.cache, '.claude-plugin/plugin.json'), 'utf8'));
	assert.equal(manifest.name, 'streamient');
	assert.equal(manifest.mcpServers, undefined);
	assert.equal(existsSync(join(fx.cache, '.mcp.json')), false);
	assert.deepEqual(Object.keys(fx.hooks).sort(), ['SessionStart', 'UserPromptSubmit']);
	const skill = readFileSync(join(fx.cache, 'skills/streamient-memory/SKILL.md'), 'utf8');
	assert.match(skill, /tag-only lookups.*writing guidelines/);
	assert.match(skill, /Never retry without the project filter/);
	assert.doesNotMatch(skill, /Search globally/);
	assert.match(skill, /reviews \(including resumed reviews\)/);
	assert.match(skill, /current visible turn/);
	assert.match(skill, /read_checkpoint.*query/);
	assert.match(skill, /read_decision.*current version and state/);
	assert.match(skill, /expected_version/);
	assert.match(skill, /authorization.*key, content or transition, and project/);
});

test('native hook crosses stdin and a copied cache path with spaces; setup remains separate', async t => {
	const fx = await fixture(t);
	const wire = join(fx.home, 'wire.json');
	const preload = join(fx.home, 'offline transport.mjs');
	writeFileSync(preload, `
		import { writeFileSync } from 'node:fs';
		globalThis.fetch = (url, options) => {
			writeFileSync(${JSON.stringify(wire)}, JSON.stringify({ url, body: JSON.parse(options.body) }));
			return Response.json(${JSON.stringify(reply({ notes: { hits: [passage(atlas)] } }))});
		};
	`);
	const prompt = fx.prompt();
	assert.equal(prompt.turn_id, undefined);
	const result = fx.invoke(JSON.stringify(prompt), preload);
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, '');
	assert.match(context(JSON.parse(result.stdout)), /check with the release team/);
	const sent = JSON.parse(readFileSync(wire, 'utf8'));
	assert.deepEqual(sent, {
		url: resource,
		body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
			name: 'search_knowledge', arguments: { query: 'release cadence', project_id: atlas, types: ['notes', 'memory'], mode: 'keyword', per_page: 3, max_results: 3 },
			_meta: { 'com.streamient/include_passages': true }
		} }
	});
	const malformed = fx.invoke(JSON.stringify(prompt).replace(/"prompt":.*/, '"prompt":'), preload);
	assert.equal(malformed.status, 0, malformed.stderr);
	assert.equal(malformed.stdout, '');
	assert.equal(fx.invoke(JSON.stringify(fx.prompt('Why?')), preload).stdout, '');
	assert.equal(existsSync(join(fx.home, '.config', 'streamient-codex')), false);
	const usage = spawnSync(process.execPath, [join(fx.cache, 'setup.mjs')], { encoding: 'utf8' });
	assert.equal(usage.status, 1);
	assert.match(usage.stderr, /login\|renew/);
});

test('native resume and compact re-read current evidence at most once each for the retained turn', async t => {
	const fx = await fixture(t);
	const prompt = fx.prompt('In beacon, what was the release cadence decision?', { prompt_id: '550e8400-e29b-41d4-a716-446655440000' });
	assert.equal(await fx.submit(fx.session('startup')), undefined);
	assert.match(context(await fx.submit(prompt)), new RegExp(beacon));
	assert.equal(await fx.submit(prompt), undefined);
	assert.match(context(await fx.submit(fx.prompt('Why?'))), new RegExp(beacon));
	for (const event of ['resume', 'compact']) {
		assert.match(context(await fx.submit(fx.session(event)), 'SessionStart'), new RegExp(beacon));
		assert.equal(await fx.submit(fx.session(event)), undefined);
	}
	assert.deepEqual(fx.calls.map(call => call.arguments.project_id), [beacon, beacon, beacon, beacon]);
	assert.equal(await fx.submit(fx.session('clear')), undefined);
	assert.equal(await fx.submit(fx.prompt('Why?')), undefined);
	assert.equal(await fx.submit(fx.session('resume')), undefined);
});

test('mixed-project resumes yield a local checkpoint hint and clear earlier automatic scope', async t => {
	const fx = await fixture(t);
	await fx.submit(fx.prompt());
	fx.calls.length = 0;
	for (const prompt of ['Continue the Atlas and Beacon migration', 'Proceed']) {
		assert.match(context(await fx.submit(fx.prompt(prompt))), /each explicitly named project separately.*current checkpoint and decisions.*approval boundaries/);
	}
	assert.match(context(await fx.submit(fx.session('compact')), 'SessionStart'), /current checkpoint and decisions/);
	assert.equal(await fx.submit(fx.prompt('No memory')), undefined);
	for (const event of [fx.prompt('Proceed'), fx.session('resume'), fx.session('compact')]) assert.equal(await fx.submit(event), undefined);
	assert.deepEqual(fx.calls, []);
});

test('a shared checkout needs one local alias and clears it on a mixed or unscoped turn', async t => {
	const fx = await fixture(t);
	const repo = fx.config.repositories[fx.cwd];
	delete repo.defaultProject;
	repo.shared = true;
	fx.write('config', fx.config);
	assert.equal(await fx.submit(fx.prompt()), undefined);
	assert.match(context(await fx.submit(fx.prompt('Beacon: check the release cadence'))), new RegExp(beacon));
	assert.match(context(await fx.submit(fx.prompt('Why?'))), new RegExp(beacon));
	assert.equal(await fx.submit(fx.prompt('Beacon: check the release cadence and Atlas')), undefined);
	assert.equal(await fx.submit(fx.prompt('Why?')), undefined);
	assert.deepEqual(fx.calls.map(call => call.arguments.project_id), [beacon, beacon]);
});

test('verify current decision metadata with a scoped read and drop superseded, revoked or mismatched results', async t => {
	const fx = await fixture(t);
	let record = current(atlas);
	fx.handle(({ name, arguments: args }) => name === 'search_knowledge' ? {
		memory: { hits: [{ id: decisionId, project_id: args.project_id, decision_key: key, decision_version: 1 }] }
	} : record);
	const added = context(await fx.submit(fx.prompt()));
	assert.match(added, /Use read_decision with the key and project/);
	assert.deepEqual(JSON.parse(added.split('\n')[1]), { type: 'decision', id: decisionId, key, version: 1, read_required: true });
	assert.equal(fx.calls.at(-1).name, 'read_decision');
	assert.deepEqual(fx.calls.at(-1).arguments, { project_id: atlas, key });
	assert.equal(await fx.submit(fx.prompt(), 'codex'), undefined);
	assert.equal(fx.calls.at(-1).name, 'search_knowledge');
	const stale = current(atlas);
	stale.current.at = '2000-01-01T00:00:00Z';
	for (record of [current(atlas, 2), { ...current(atlas), state: 'revoked', current: null }, current(beacon), stale]) {
		assert.equal(await fx.submit(fx.prompt()), undefined);
	}
});

test('untrusted or opted-out turns stay offline, including expired grants and unconfigured roots', async t => {
	const fx = await fixture(t);
	const other = join(fx.home, 'other worktree');
	mkdirSync(join(other, '.git'), { recursive: true });
	for (const event of [
		fx.prompt(question, { cwd: other }),
		fx.prompt(question, { attachments: [{ type: 'document', file_path: '/private' }] }),
		fx.prompt(question, { agent_id: 'agent' }),
		fx.prompt('Can you answer with memory turned off?'),
		fx.prompt('<pasted_content id="1">' + question + '</pasted_content>'),
		fx.prompt('What is the password policy?'),
		fx.prompt('In unknown, ' + question)
	]) assert.equal(await fx.submit(event), undefined);
	fx.write('grant', grant(Math.floor(Date.now() / 1000) - 60));
	assert.equal(await fx.submit(fx.prompt()), undefined);
	fx.write('grant', grant(undefined, 'mcp:write'));
	assert.equal(await fx.submit(fx.prompt()), undefined);
	fx.write('grant', grant());
	fx.config.repositories[fx.cwd].retrieval = false;
	fx.write('config', fx.config);
	assert.equal(await fx.submit(fx.prompt()), undefined);
	assert.deepEqual(fx.destinations, []);
});

test('quietly exits at the process deadline when the read stalls', async t => {
	const fx = await fixture(t);
	const started = join(fx.home, 'started');
	const preload = join(fx.home, 'stalled.mjs');
	writeFileSync(preload, `
		import { writeFileSync } from 'node:fs';
		globalThis.fetch = () => {
			writeFileSync(${JSON.stringify(started)}, 'yes');
			return new Promise(() => {});
		};
	`);
	const time = performance.now();
	const result = fx.invoke(JSON.stringify(fx.prompt()), preload);
	const elapsed = performance.now() - time;
	assert.equal(existsSync(started), true);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, '');
	assert.ok(elapsed >= 800 && elapsed < 1300, `hook elapsed: ${elapsed} ms`);
});

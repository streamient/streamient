import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runHook } from './context.mjs';

export const directory = join(homedir(), '.config', 'streamient-claude');

export function adapt(event) {
	const { session_id, hook_event_name, cwd, agent_id, source, prompt_id, prompt, attachments, images, items } = event ?? {};
	const common = { session_id, hook_event_name, cwd, agent_id };
	if (hook_event_name === 'UserPromptSubmit') {
		const text = typeof prompt === 'string' ? prompt.replace(/\bno\s+memory\b/gi, 'No memory') : prompt;
		return { ...common, prompt: text, attachments, images, items, turn_id: prompt_id ?? randomUUID() };
	}
	if (hook_event_name === 'SessionStart') return { ...common, source: source === 'startup' ? 'clear' : source };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runHook(adapt, { directory, client: 'claude' });

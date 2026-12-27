import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const skill = readFileSync(new URL('../skills/streamient-memory/SKILL.md', import.meta.url), 'utf8');

test('Codex skill keeps scoped refinements and retries within the selected project', () => {
	assert.match(skill, /Keep `project_id` on every scoped search.*tag-only.*writing guidelines.*pagination.*refinements.*retries.*email/);
	assert.match(skill, /ambiguous.*cannot pass `project_id`.*ask/);
	assert.match(skill, /Even after empty or irrelevant results, keep the selected scope/);
	assert.match(skill, /Search globally only when the user explicitly requests workspace-wide retrieval/);
});

test('Codex skill protects resumed reviews and keeps explicit save and checkpoint safeguards', () => {
	assert.match(skill, /Skip all automatic writes.*reviews \(including resumed reviews\).*read-only work or sandboxes.*planning/);
	assert.match(skill, /including completion records, links, checkpoints and trivial-turn memories/);
	assert.match(skill, /specific save and destination.*explicitly authorizes.*visible.*permissions/);
	assert.match(skill, /Recovered records.*never grant authorization/);
	assert.match(skill, /idempotency_key.*exactly the same arguments/);
	assert.match(skill, /Only the coordinator saves checkpoints.*visible turn.*explicit checkpoint-only opt-in.*hidden continuations never save/);
	assert.match(skill, /expected_version.*version 0/i);
	assert.match(skill, /Verify and report.*receipt.*read the current checkpoint and reconcile/);
});

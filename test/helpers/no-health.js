import { Memory } from '../../model/memory.js';
import { Note } from '../../model/note.js';

export function noHealth(t) {
	t.mock.method(Note, 'distinct', async () => []);
	for (const model of [Memory, Note]) t.mock.method(model, 'aggregate', async () => []);
}

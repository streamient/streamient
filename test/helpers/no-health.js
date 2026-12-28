import { Memory } from '../../model/memory.js';
import { Note } from '../../model/note.js';

export function noHealth(t) {
	for (const model of [Memory, Note]) t.mock.method(model, 'aggregate', async () => []);
}

import { TrashCleanup } from '../../model/trash_cleanup.js';
import { Memory } from '../../model/memory.js';
import { Note } from '../../model/note.js';

export function noPendingTrash(t) {
	t.mock.method(Note, 'distinct', async () => []);
	t.mock.method(TrashCleanup, 'distinct', async () => []);
}

export function noHealth(t) {
	noPendingTrash(t);
	for (const model of [Memory, Note]) t.mock.method(model, 'aggregate', async () => []);
}

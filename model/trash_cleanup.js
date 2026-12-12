import mongoose from './mongoose.js';

// Committed with the source deletion. Keep the receipt until both downstream
// deletes succeed, including after a scheduler restart.
const schema = new mongoose.Schema({
	host_id: { type: String, required: true, index: true },
	type: { type: String, required: true },
	source_id: { type: mongoose.Schema.Types.ObjectId, required: true },
}, { read: 'secondaryPreferred' });

schema.index({ type: 1, _id: 1 });
export const TrashCleanup = mongoose.model('TrashCleanup', schema);

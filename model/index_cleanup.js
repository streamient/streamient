import mongoose from './mongoose.js';

// The source may already be deleted or owned by a different publication.
const schema = new mongoose.Schema({
	host_id: { type: String, required: true, index: true },
	type: { type: String, required: true },
	source_ids: { type: [String], required: true },
	claims: { type: [String], required: true },
	retry_at: { type: Date, default: Date.now, index: true },
}, { read: 'secondaryPreferred' });

export const IndexCleanup = mongoose.model('IndexCleanup', schema);

import mongoose from './mongoose.js';

const receiptSchema = new mongoose.Schema({
	_id: { type: String, required: true },
	host_id: { type: String, required: true, index: true },
	fingerprint: { type: String, required: true },
	record: { type: mongoose.Schema.Types.ObjectId, required: true },
}, { read: 'secondaryPreferred' });

export const McpWriteReceipt = mongoose.model('McpWriteReceipt', receiptSchema);

import mongoose from './mongoose.js';

const aiUsageSchema = new mongoose.Schema({
	host_id: { type: String, required: true },
	day: { type: String, required: true },
	key_source: { type: String, enum: ['workspace', 'managed', 'byok'], required: true },
	provider: String,
	model: String,
	workflows: Number,
	byok_workflows: Number,
	counted_workflows: Number,
	calls: Number,
	input_tokens: Number,
	cached_tokens: Number,
	cache_write_tokens: Number,
	output_tokens: Number,
	thinking_tokens: Number,
	reported_calls: Number,
	reported_usd: Number,
	estimated_calls: Number,
	estimated_usd: Number,
	unpriced_calls: Number,
}, { read: 'secondaryPreferred' });

aiUsageSchema.index({ host_id: 1, day: 1, key_source: 1, provider: 1, model: 1 }, { unique: true });

export const AiUsage = mongoose.model('AiUsage', aiUsageSchema);

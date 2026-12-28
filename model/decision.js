import mongoose from './mongoose.js';

const versionSchema = new mongoose.Schema({
	version: Number,
	title: String,
	content: String,
	tags: [String],
	actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
	at: Date,
	state: { type: String, enum: ['superseded', 'revoked'] },
	ended_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
	ended_at: Date,
}, { _id: false });

const schema = new mongoose.Schema({
	host_id: { type: String, required: true },
	project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
	key: { type: String, required: true },
	version: { type: Number, required: true },
	current: { type: versionSchema, default: null },
	history: { type: [versionSchema], select: false },
}, { timestamps: true, read: 'secondaryPreferred' });

schema.index({ host_id: 1, project: 1, key: 1 }, { unique: true });

export const Decision = mongoose.model('Decision', schema);

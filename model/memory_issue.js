import mongoose from './mongoose.js';

const objectid = mongoose.Schema.Types.ObjectId;
const evidence = new mongoose.Schema({
	id: { type: objectid, required: true },
	type: { type: String, enum: ['memory', 'notes', 'decision'], required: true },
	stamp: Date,
	version: Number,
	fingerprint: String,
	excerpt: String,
}, { _id: false });

const action = new mongoose.Schema({
	action: String,
	actor: { type: objectid, ref: 'User' },
	at: Date,
	reason: String,
	versions: [String],
	decisionVersion: Number,
	previousContent: String,
	primary: Number,
	primaryId: objectid,
	primaryTitle: String,
	content: String,
	scopes: { type: [String], default: undefined },
}, { _id: false });

const schema = new mongoose.Schema({
	host_id: { type: String, required: true },
	project: { type: objectid, ref: 'Project', required: true },
	pair: { type: String, required: true },
	records: [evidence],
	type: { type: String, enum: ['duplicate', 'conflict'] },
	status: { type: String, enum: ['open', 'resolved'], default: 'open' },
	revision: Number,
	invalidated: Boolean,
	title: String,
	explanation: String,
	suggestion: String,
	history: [action],
}, { timestamps: true, read: 'secondaryPreferred' });

schema.index({ host_id: 1, project: 1, pair: 1 }, { unique: true });
schema.index({ host_id: 1, project: 1, status: 1, updatedAt: -1, _id: -1 });
schema.index({ host_id: 1, 'records.id': 1 });

export const MemoryIssue = mongoose.model('MemoryIssue', schema);

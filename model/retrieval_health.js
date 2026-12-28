import mongoose from './mongoose.js';

const objectid = mongoose.Schema.Types.ObjectId;
const health = new mongoose.Schema({
	issue: { type: objectid, required: true },
	role: { type: String, enum: ['primary', 'merged', 'proposal', 'scoped', 'historical', 'current'], required: true },
	content: String,
	scope: String,
	version: Date,
	peer: objectid,
	peerType: { type: String, enum: ['memory', 'notes', 'decision'] },
	peerVersion: Date,
	decision: objectid,
	decisionVersion: Number,
	decisionScope: String,
}, { _id: false });

export function retrievalHealth(schema) {
	schema.add({ health: { type: health, select: false } });
	schema.index({ host_id: 1, project: 1, 'health.decision': 1 }, { partialFilterExpression: { 'health.issue': { $exists: true } } });
}

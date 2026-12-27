import mongoose from './mongoose.js';
import { CHECKPOINT_STAGES, CHECKPOINT_TEXT_FIELDS } from '../modules/task_checkpoint.js';

const snapshot = new mongoose.Schema({
	...Object.fromEntries(CHECKPOINT_TEXT_FIELDS.map(field => [field, String])),
	stage: { type: String, enum: CHECKPOINT_STAGES },
	references: [String],
	decision_keys: [String],
}, { _id: false });

const schema = new mongoose.Schema({
	host_id: { type: String, required: true },
	project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
	task_key: { type: String, required: true },
	version: { type: Number, required: true },
	snapshot: { type: snapshot, required: true },
}, { timestamps: true, read: 'secondaryPreferred' });

schema.index({ host_id: 1, project: 1, task_key: 1 }, { unique: true });

export const TaskCheckpoint = mongoose.model('TaskCheckpoint', schema);

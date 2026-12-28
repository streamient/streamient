import mongoose from './mongoose.js';

// One fixed document serializes both plans, currencies and code uses. Paid slots never roll over.
export const LifetimePilot = mongoose.model('LifetimePilot', new mongoose.Schema({
	_id: String,
	offer: mongoose.Schema.Types.Mixed,
	codes: [mongoose.Schema.Types.Mixed],
	orders: [mongoose.Schema.Types.Mixed],
}, { timestamps: true, read: 'secondaryPreferred' }));

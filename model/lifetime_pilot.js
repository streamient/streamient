import config from '../config.js';
import mongoose from './mongoose.js';

// Each hosting region shares one cap across plans. Keep the existing US ledger intact.
export function lifetimePilotId() {
	return config.stripe.currency === 'eur' ? 'founding-v1-eu' : 'founding-v1';
}

export const LifetimePilot = mongoose.model('LifetimePilot', new mongoose.Schema({
	_id: String,
	offer: mongoose.Schema.Types.Mixed,
	codes: [mongoose.Schema.Types.Mixed],
	orders: [mongoose.Schema.Types.Mixed],
}, { timestamps: true, read: 'secondaryPreferred' }));

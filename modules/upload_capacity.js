import mongoose from '../model/mongoose.js';
import { User } from '../model/user.js';

export function withUploadCapacity(model, { userId, hostId, states, limit, error }, write, session) {
	const admit = async (session) => {
		// Admissions contend on the same document across replicas. A failed write
		// or capacity check rolls back the admission with no slot to reclaim.
		const user = await User.updateOne({ _id: userId }, { $inc: { __v: 1 } }, { session, timestamps: false });
		if (!user.matchedCount) throw Object.assign(new Error('User is no longer available'), { status: 404, code: 'user_not_found' });
		const result = await write(session);
		if (result == null) return result;
		const filter = { user: new mongoose.Types.ObjectId(userId), host_id: hostId, state: { $in: states } };
		const active = await model.collection.countDocuments(filter, { session, limit: limit + 1 });
		if (active > limit) throw error;
		return result;
	};
	return session ? admit(session) : mongoose.connection.transaction(admit);
}

import assert from 'node:assert/strict';
import mongoose from '../../model/mongoose.js';
import { Tenant } from '../../modules/tenancy.js';
import { TrashCleanup } from '../../model/trash_cleanup.js';

export function mockTrashCleanup(t) {
	const pending = new Map();
	const updateTenant = Tenant.updateOne;
	t.mock.method(Tenant, 'updateOne', function (filter, update, options) {
		if (!update.$inc?.email_purge_revision) return updateTenant.call(this, filter, update, options);
		assert.ok(filter.host_id);
		assert.equal(options.session, 'retention-session');
		return Promise.resolve({ matchedCount: 1 });
	});
	let nextId = 0;
	t.mock.method(mongoose.connection, 'transaction', async (callback) => callback('retention-session'));
	t.mock.method(TrashCleanup, 'create', async ([doc], { session }) => {
		assert.equal(session, 'retention-session');
		const receipt = { _id: ++nextId, ...doc };
		pending.set(nextId, receipt);
		return [receipt];
	});
	t.mock.method(TrashCleanup, 'find', ({ type, _id }) => ({
		sort() { return this; },
		limit(size) { return { lean: async () => [...pending.values()].filter((row) => row.type === type && row._id > (_id?.$gt || 0)).slice(0, size) }; },
	}));
	t.mock.method(TrashCleanup, 'deleteMany', async ({ type, host_id, _id }) => {
		for (const id of _id.$in) {
			assert.equal(pending.get(id).type, type);
			assert.equal(pending.get(id).host_id, host_id);
			pending.delete(id);
		}
	});
	return pending;
}

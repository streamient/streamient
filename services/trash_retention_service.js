import mongoose from '../model/mongoose.js';
import { TrashCleanup } from '../model/trash_cleanup.js';
import { removeDocumentsBySourceIds } from '../modules/typesense.js';
import { removeLinksForItems } from './graph_service.js';
import { TRASH_MODEL_MAP } from './trash_service.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('trash-retention');
const DAY_MS = 24 * 60 * 60 * 1000;
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_BATCH_SIZE = 500;

export function buildTrashRetentionQuery(type, cutoff) {
	if (type === 'emails') {
		return {
			$or: [
				{ in_trash: true, trashed_at: { $lte: cutoff } },
				{ in_trash: { $ne: true }, mailbox: 'spam', updatedAt: { $lte: cutoff } },
			],
		};
	}
	return { in_trash: true, trashed_at: { $lte: cutoff } };
}

async function cleanupReferences(type, tsType, receipts, options, errors) {
	const grouped = new Map();
	for (const receipt of receipts) {
		if (!grouped.has(receipt.host_id)) grouped.set(receipt.host_id, []);
		grouped.get(receipt.host_id).push(receipt);
	}
	for (const [hostId, rows] of grouped) {
		const ids = rows.map((row) => String(row.source_id));
		const recordError = (operation, err) => {
			errors.push({ type, operation, host_id: hostId, count: ids.length, message: err?.message || String(err) });
			log.error({ err, type, operation, host_id: hostId, count: ids.length }, 'Trash retention cleanup error');
		};
		// Both operations are idempotent. Always try search even if graph failed.
		const before = errors.length;
		try { await options.removeGraphLinks(hostId, ids); } catch (err) { recordError('graph_cleanup', err); }
		try { await options.removeSearchDocuments(hostId, tsType, ids); } catch (err) { recordError('typesense_cleanup', err); }
		if (errors.length !== before) continue;
		try {
			await TrashCleanup.deleteMany({ host_id: hostId, type, _id: { $in: rows.map((row) => row._id) } });
		} catch (err) {
			recordError('cleanup_ack', err);
		}
	}
}

async function runTypeRetention(type, { model, tsType }, options, summary) {
	const { cutoff, batchSize } = options;
	const query = buildTrashRetentionQuery(type, cutoff);

	// Visit each outstanding receipt once per run, even if cleanup keeps failing.
	let after;
	while (true) {
		const pending = await TrashCleanup.find({ type, ...(after && { _id: { $gt: after } }) }).sort({ _id: 1 }).limit(batchSize).lean();
		if (!pending.length) break;
		await cleanupReferences(type, tsType, pending, options, summary.errors);
		if (pending.length < batchSize) break;
		after = pending.at(-1)._id;
	}

	while (true) {
		const docs = await model.find(query).select('_id host_id').limit(batchSize).lean();
		if (!docs.length) break;
		const receipts = [];
		summary.batches++;
		try {
			for (const doc of docs) {
				const receipt = await mongoose.connection.transaction(async (session) => {
					const deleted = await model.findOneAndDelete({ $and: [query, { _id: doc._id, host_id: doc.host_id }] }, { session, projection: { _id: 1, host_id: 1 } }).lean();
					if (!deleted) return null;
					const [row] = await TrashCleanup.create([{ type, host_id: deleted.host_id, source_id: deleted._id }], { session });
					return row;
				});
				if (receipt) receipts.push(receipt);
			}
		} finally {
			summary.deleted += receipts.length;
			await cleanupReferences(type, tsType, receipts, options, summary.errors);
		}
		if (!receipts.length || docs.length < batchSize) break;
	}
}

export async function runTrashRetentionCleanup({
	now = new Date(),
	models = TRASH_MODEL_MAP,
	removeSearchDocuments = removeDocumentsBySourceIds,
	removeGraphLinks = removeLinksForItems,
	batchSize = TRASH_RETENTION_BATCH_SIZE,
} = {}) {
	const cutoff = new Date(now.getTime() - TRASH_RETENTION_DAYS * DAY_MS);
	const summary = { cutoff, deleted: 0, types: {}, errors: [] };
	for (const [type, entry] of Object.entries(models)) {
		const result = { deleted: 0, batches: 0, errors: [] };
		try {
			await runTypeRetention(type, entry, { cutoff, batchSize, removeSearchDocuments, removeGraphLinks }, result);
		} catch (err) {
			result.errors.push({ type, operation: 'retention', message: err?.message || String(err) });
			log.error({ err, type }, 'Trash retention type error');
		}
		summary.types[type] = result;
		summary.deleted += result.deleted;
		summary.errors.push(...result.errors);
	}
	return summary;
}

export async function runEmailRetentionCleanup({ emailModel, ...options } = {}) {
	const models = { emails: { model: emailModel || TRASH_MODEL_MAP.emails.model, tsType: 'emails' } };
	const summary = await runTrashRetentionCleanup({ ...options, models });
	return { deleted: summary.deleted, cutoff: summary.cutoff, errors: summary.errors };
}

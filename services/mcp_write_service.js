import { createHash } from 'node:crypto';
import { sanitizeText } from '../modules/text_sanitize.js';
import { McpWriteReceipt } from '../model/mcp_write_receipt.js';

function invalidTags(message) {
	return Object.assign(new Error(message), { status: 400, code: 'invalid_tags' });
}

export function normalizeMcpWriteTags(tags, ctx) {
	if (ctx.channel !== 'mcp' || tags === undefined) return tags;
	if (!Array.isArray(tags)) throw invalidTags('Tags must be an array of strings.');
	const unique = new Set();
	for (const value of tags) {
		const tag = typeof value === 'string' ? sanitizeText(value).trim() : '';
		if (!tag || tag.length > 200) throw invalidTags('Each tag must contain 1–200 characters.');
		unique.add(tag);
		if (unique.size > 30) throw invalidTags('Provide at most 30 distinct tags.');
	}
	return [...unique];
}

export function mcpIdempotencyKey(ctx) {
	if (ctx.channel !== 'mcp' || ctx.idempotency_key === undefined) return;
	const key = typeof ctx.idempotency_key === 'string' ? ctx.idempotency_key.trim() : '';
	if (!key || key.length > 128 || /\p{C}/u.test(key)) {
		throw Object.assign(new Error('The idempotency key must contain 1–128 printable characters.'), { status: 400, code: 'invalid_idempotency_key' });
	}
	return key;
}

function hash(value) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function publishMcpCreate(Model, write, payload, key, persist) {
	if (!key) return { item: await write.publish(persist), duplicate: false };
	const { host_id, owner, project } = payload;
	const _id = hash([host_id, String(owner), Model.modelName, key]);
	const fingerprint = hash(payload);
	let receiptCollision;
	const publish = () => write.publish(async (session) => {
		const receipt = await McpWriteReceipt.findById(_id).session(session).read('primary').lean();
		if (receipt) {
			if (receipt.fingerprint !== fingerprint) throw Object.assign(new Error('This idempotency key was already used for a different create request.'), { status: 409, code: 'idempotency_conflict' });
			const item = await Model.findOne({ _id: receipt.record, host_id, owner, project, in_trash: { $ne: true } }).session(session).read('primary').lean();
			if (!item) throw Object.assign(new Error('The record for this idempotency key is no longer available in the destination project.'), { status: 409, code: 'idempotency_record_unavailable' });
			return { item, duplicate: true };
		}
		const item = await persist(session);
		try {
			await McpWriteReceipt.create([{ _id, host_id, fingerprint, record: item._id }], { session });
		} catch (err) {
			if (err.code === 11000 && err.keyPattern?._id === 1) receiptCollision = err;
			throw err;
		}
		return { item, duplicate: false };
	});
	try {
		return await publish();
	} catch (err) {
		// Requests for different projects have separate project fences and can race
		// for the same receipt. MongoDB rolls back the losing record insertion.
		if (err !== receiptCollision) throw err;
		return publish();
	}
}

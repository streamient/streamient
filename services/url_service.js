import { randomUUID } from 'node:crypto';
import { requireActiveProject, acquireProjectWrite } from './project_service.js';
import { validatePublicUrl } from '../modules/public_url.js';
import { Url } from '../model/url.js';
import { queryForSave, textWindowProjection } from '../model/mongoose.js';
import { searchCollection, indexDocument, removeDocument, syncCrawledPageProject } from '../modules/typesense.js';
import { extractUrlContent } from '../modules/url_content_extractor.js';
import { emitToTenant } from '../modules/socket.js';
import { invalidateGraphCache, removeLinksForItem } from './graph_service.js';
import * as audit from './audit_service.js';
import { saveScreenshot, saveScreenshotDataUrl, signScreenshotUrl } from '../modules/screenshot.js';
import { normalizeUrl } from '../modules/screenshot.js';
import { createLogger } from '../modules/logger.js';
import { syncStreamientItem } from './obsidian_sync_service.js';
import { normalizeMcpWriteTags } from './mcp_write_service.js';
import { renderFile } from 'pug';
import { fileURLToPath } from 'node:url';

const log = createLogger('url');

export function attachScreenshotUrl(doc) {
	if (!doc) return doc;
	const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
	if (obj.screenshot) {
		obj.screenshot_url = signScreenshotUrl(obj.screenshot);
	}
	obj.html = doc.$locals?.writeHtml || renderFile(fileURLToPath(new URL('../views/ajax/url_item.pug', import.meta.url)), { url: obj, cache: true });
	if (doc.sync_warning) obj.sync_warning = doc.sync_warning;
	return obj;
}

function attachScreenshotUrls(docs) {
	return docs.map(attachScreenshotUrl);
}

export async function saveUrl(userId, host_id, data, ctx = {}) {
	const tags = normalizeMcpWriteTags(data.tags, ctx);
	const project = await requireActiveProject(host_id, data.project);
	const rawUrl = String(data.url || '').trim();
	validatePublicUrl(rawUrl);
	const normalizedUrl = normalizeUrl(rawUrl);
	const duplicateQuery = {
		host_id,
		project,
		in_trash: { $ne: true },
		$or: [
			{ normalized_url: normalizedUrl },
			{ url: rawUrl },
			{ url: normalizedUrl },
		],
	};
	const existingUrl = await queryForSave(Url.findOne(duplicateQuery));

	if (existingUrl) {
		const screenshot = await saveClientScreenshot(rawUrl, data.screenshot_data_url, host_id);
		return updateDuplicateUrl(existingUrl, normalizedUrl, screenshot);
	}

	let extracted = {};
	try {
		extracted = await extractUrlContent(rawUrl);
	} catch (err) {
		log.error({ err }, 'URL extraction error');
	}

	const screenshot = await saveClientScreenshot(rawUrl, data.screenshot_data_url, host_id);

	const { release, publish } = await acquireProjectWrite(host_id, project, ctx);
	let urlDoc;
	try {
		urlDoc = await publish(async (session) => {
			// The project fence serializes competing saves before checking for a duplicate.
			const existing = await queryForSave(Url.findOneAndUpdate(duplicateQuery, { $inc: { __v: 0 } }, { timestamps: false, returnDocument: 'after' }).session(session));
			if (existing) return updateDuplicateUrl(existing, normalizedUrl, screenshot, session);
			return persistUrl({
				url: rawUrl,
				normalized_url: normalizedUrl,
				title: data.title || extracted.title || rawUrl,
				description: data.description || extracted.description || '',
				tags: tags || [],
				og_image: extracted.og_image || '',
				screenshot: screenshot || '',
				text_content: extracted.text_content || '',
				crawl_enabled: data.crawl_enabled || false,
				project,
				owner: userId,
				host_id,
			}, session);
		});
	} finally {
		await release();
	}

	if (urlDoc.$locals?.wasDuplicate) return urlDoc;
	await publishUrlCreated(userId, host_id, urlDoc, ctx);

	if (!screenshot) {
		// Fire-and-forget: capture screenshot in background
		saveScreenshot(rawUrl).then((filename) => {
			if (filename) {
				Url.updateOne({ _id: urlDoc._id, screenshot: '' }, { $set: { screenshot: filename } }).catch(() => {});
			}
		}).catch((err) => log.error({ err }, 'Screenshot capture error'));
	}

	return urlDoc;
}

async function persistUrl(payload, session) {
	return session ? (await Url.create([payload], { session }))[0] : Url.create(payload);
}

async function publishUrlCreated(userId, host_id, urlDoc, ctx) {
	const socketItem = attachScreenshotUrl(urlDoc);
	if (!ctx.compact && urlDoc.$locals) urlDoc.$locals.writeHtml = socketItem.html;
	emitToTenant(host_id, 'url:created', socketItem);
	invalidateGraphCache(host_id).catch(() => {});
	audit.log({ action: 'create', resource: 'url', resource_id: urlDoc._id.toString(), user_id: userId, host_id, ...ctx });
	await syncStreamientItem('url', urlDoc._id, host_id, { item: urlDoc }).catch((err) => {
		log.error({ err, url_id: urlDoc._id }, 'Obsidian URL export deferred');
		urlDoc.sync_warning = 'The item was saved. Obsidian sync is pending.';
	});
}

export async function copyUrl(userId, host_id, source, project, ctx = {}) {
	const { release, publish } = await acquireProjectWrite(host_id, project, ctx);
	let urlDoc;
	try {
		validatePublicUrl(source.url);
		urlDoc = await publish((session) => persistUrl({ url: source.url, normalized_url: normalizeUrl(source.url), title: source.title, description: source.description, tags: source.tags || [], og_image: source.og_image || '', screenshot: source.screenshot || '', text_content: source.text_content || '', crawl_enabled: false, project, owner: userId, host_id, is_indexed: false }, session));
	} finally {
		await release();
	}
	await publishUrlCreated(userId, host_id, urlDoc, ctx);
	return urlDoc;
}

async function updateDuplicateUrl(urlDoc, normalizedUrl, screenshot, session) {
	const changed = !urlDoc.normalized_url || screenshot;
	if (!urlDoc.normalized_url) urlDoc.normalized_url = normalizedUrl;
	if (screenshot) urlDoc.screenshot = screenshot;
	if (changed && typeof urlDoc.save === 'function') {
		if (session) await urlDoc.save({ session });
		else await urlDoc.save().catch((err) => log.error({ err }, 'URL duplicate update error'));
	}
	urlDoc.$locals = urlDoc.$locals || {};
	urlDoc.$locals.wasDuplicate = true;
	return urlDoc;
}

async function saveClientScreenshot(rawUrl, dataUrl, host_id) {
	if (!dataUrl) {
		return '';
	}

	try {
		return await saveScreenshotDataUrl(rawUrl, dataUrl, host_id);
	} catch (err) {
		log.error({ err }, 'Client screenshot save error');
		return '';
	}
}

export async function listUrls(host_id, projectId, { page = 1, limit = 50, offset, mcp = false } = {}) {
	const start = offset === undefined ? (page - 1) * limit : Number(offset);
	if (!Number.isSafeInteger(start) || start < 0) throw Object.assign(new Error('offset must be a nonnegative integer'), { status: 400 });
	const query = { host_id, in_trash: { $ne: true } };
	if (projectId) query.project = projectId;

	const docs = await Url.find(query)
		.select(mcp ? 'title url project tags description crawl_enabled' : '-text_content')
		.sort({ createdAt: -1, _id: -1 })
		.skip(start)
		.limit(limit)
		.lean();
	return mcp ? docs : attachScreenshotUrls(docs);
}

export async function getUrl(host_id, urlId, { mcp = false, range } = {}) {
	if (mcp && range) return Url.findOne({ _id: urlId, host_id, in_trash: { $ne: true } }).select({
		title: 1, url: 1, description: 1, tags: 1, project: 1, crawl_enabled: 1, last_crawled: 1, updatedAt: 1,
		...textWindowProjection('$text_content', range),
	}).lean();
	if (mcp) return Url.findOne({ _id: urlId, host_id, in_trash: { $ne: true } }).select('-crawl_resync -crawl_step -crawl_frontier -crawl_visited -screenshot -og_image').lean();
	const doc = await Url.findOne({ _id: urlId, host_id }).lean();
	return attachScreenshotUrl(doc);
}

export async function updateUrl(host_id, urlId, data, ctx = {}) {
	const tags = normalizeMcpWriteTags(data.tags, ctx);
	const filter = { _id: urlId, host_id, ...(ctx.expected_project ? { project: ctx.expected_project } : {}), in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) };
	const current = await Url.findOne(filter).lean();
	if (!current) return null;
	await requireActiveProject(host_id, data.project !== undefined ? data.project : current.project);
	const update = {};
	if (data.url !== undefined) {
		const address = String(data.url || '').trim();
		validatePublicUrl(address);
		if (new URL(address).href !== new URL(current.url).href) throw Object.assign(new Error('Save the new address as a separate URL.'), { status: 409, code: 'url_address_change' });
	}
	if (data.title !== undefined) update.title = data.title;
	if (data.description !== undefined) update.description = data.description;
	if (tags !== undefined) update.tags = tags;
	const moving = data.project !== undefined && String(data.project) !== String(current.project);
	if (moving) {
		update.project = data.project;
		update.page_project_pending = randomUUID();
	}
	// A crawl toggle leaves the saved URL searchable while page cleanup retries.
	const changesSearchFields = Object.keys(update).length > 0;
	if (data.crawl_enabled !== undefined && typeof data.crawl_enabled !== 'boolean') throw Object.assign(new Error('crawl_enabled must be a boolean.'), { status: 400 });
	const crawlChanged = data.crawl_enabled !== undefined && data.crawl_enabled !== Boolean(current.crawl_enabled);
	if (crawlChanged) {
		filter.crawl_enabled = data.crawl_enabled ? { $ne: true } : true;
		update.crawl_enabled = data.crawl_enabled;
	}
	if (update.crawl_enabled === false) {
		// Cleanup removes all pages. Re-enabling must start at the root.
		Object.assign(update, { page_cleanup_pending: randomUUID(), crawl_partial: false, crawl_resync: null, crawl_step: randomUUID(), crawl_frontier: [], crawl_visited: [] });
	}
	if (update.crawl_enabled === true) update.page_cleanup_pending = null;
	if (!changesSearchFields && !crawlChanged && (data.project !== undefined || data.crawl_enabled !== undefined)) return ctx.compact ? current : attachScreenshotUrl(current);
	if (!changesSearchFields && data.crawl_enabled === undefined) throw Object.assign(new Error('Provide at least one URL field to update.'), { status: 400, code: 'empty_url_update' });
	update.is_indexed = false;
	if (ctx.expected_updated_at) update.updatedAt = new Date(Math.max(Date.now(), Date.parse(ctx.expected_updated_at) + 1));
	if (current.obsidian_source?.file_id) update['obsidian_source.export_pending'] = randomUUID();

	// A move must hold the destination project's write lease across the update,
	// fenced atomically with the record write so a deactivated project is rejected.
	const write = moving ? await acquireProjectWrite(host_id, data.project) : null;
	let urlDoc;
	try {
		const apply = (session) => Url.findOneAndUpdate(
			filter,
			{ $set: update },
			{ returnDocument: 'after', ...(ctx.expected_updated_at ? { timestamps: false } : {}), ...(session ? { session } : {}) },
		);
		urlDoc = write ? await write.publish(apply) : await apply();
	} finally {
		if (write) await write.release();
	}

	let response = urlDoc;
	let syncWarning;
	if (urlDoc) {
		if (moving && urlDoc.page_project_pending) await syncCrawledPageProject(urlDoc).catch((err) => log.error({ err, urlId }, 'Crawled page move deferred to indexer'));
		if (changesSearchFields) removeDocument(host_id, 'urls', urlId, { claim: urlDoc.index_claim || null }).catch((err) => log.error({ err }, 'Typesense remove error'));
		const socketItem = attachScreenshotUrl(urlDoc);
		emitToTenant(host_id, 'url:updated', socketItem);
		response = ctx.compact ? urlDoc.toObject?.() ?? urlDoc : socketItem;
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) {
			const details = audit.diffSnapshot(current, urlDoc);
			audit.log({ action: 'update', resource: 'url', resource_id: urlId, host_id, details, ...ctx });
		}
		await syncStreamientItem('url', urlId, host_id, { item: urlDoc }).catch((err) => { log.error({ err, item_id: urlDoc._id }, 'Obsidian export deferred after saved update'); syncWarning = 'The item was saved; Obsidian sync is pending.'; });
	}

	if (response && crawlChanged) response.crawlChanged = true;
	return syncWarning ? { ...response, sync_warning: syncWarning } : response;
}

export async function deleteUrl(host_id, urlId, ctx = {}) {
	const urlDoc = await Url.findOneAndUpdate(
		{ _id: urlId, host_id, in_trash: { $ne: true }, ...(ctx.expected_updated_at ? { updatedAt: new Date(ctx.expected_updated_at) } : {}) },
		{ $set: { in_trash: true, trashed_at: new Date(), is_indexed: false, 'obsidian_source.export_pending': randomUUID() } },
		{ returnDocument: 'after' },
	);
	let syncWarning;
	if (urlDoc) {
		await indexDocument(host_id, 'urls', urlDoc).catch((err) => log.error({ err }, 'Typesense trash index error'));
		removeLinksForItem(host_id, urlId).catch((err) => log.error({ err }, 'Remove links error'));
		emitToTenant(host_id, 'url:deleted', { _id: urlDoc._id, project: urlDoc.project, updatedAt: urlDoc.updatedAt, in_trash: true });
		invalidateGraphCache(host_id).catch(() => {});
		if (ctx.user_id) audit.log({ action: 'delete', resource: 'url', resource_id: urlId, host_id, ...ctx });
		await syncStreamientItem('url', urlId, host_id, { item: urlDoc }).catch((err) => { log.error({ err, item_id: urlDoc._id }, 'Obsidian trash export deferred after saved deletion'); syncWarning = 'The item was moved to trash; Obsidian sync is pending.'; });
	}
	const result = ctx.compact ? urlDoc && (urlDoc.toObject?.() ?? urlDoc) : attachScreenshotUrl(urlDoc);
	if (syncWarning && result) result.sync_warning = syncWarning;
	return result;
}

export async function searchUrls(host_id, query, options = {}) {
	return searchCollection(host_id, 'urls', query, {
		queryBy: 'embedding',
		...options,
	});
}

export async function countUrls(host_id) {
	return Url.countDocuments({ host_id, in_trash: { $ne: true } });
}

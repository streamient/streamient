import { createHash } from 'node:crypto';
import { SearchFilters } from '../modules/search_filters.js';
import { GraphLink } from '../model/graph_link.js';
import { Note } from '../model/note.js';
import { Memory } from '../model/memory.js';
import { Url } from '../model/url.js';
import { Email } from '../model/email.js';
import { searchGraphSimilarity, listDocuments } from '../modules/typesense.js';
import { cacheGet, cacheInvalidateScope, cacheSet } from '../modules/cache.js';
import * as audit from './audit_service.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('graph');

const MODEL_MAP = {
	notes: Note,
	memory: Memory,
	urls: Url,
	emails: Email,
};

const MAX_NODES = 500;
const MAX_MCP_NODES = 100;
const MAX_MCP_EDGES = 200;
export const DEFAULT_LINK_LIMIT = 50;
export const MAX_LINK_LIMIT = 100;
const GRAPH_NODE_TYPES = ['notes', 'memory', 'urls'];
const SEMANTIC_SAMPLE_SIZE = 50;
const SEMANTIC_THRESHOLD = 0.7;
const CACHE_TTL = 300; // 5 minutes

// ---- Link CRUD ----

export async function createLink(userId, hostId, data, ctx = {}) {
	// Validate source and target exist
	const sourceModel = MODEL_MAP[data.source_type];
	const targetModel = MODEL_MAP[data.target_type];
	if (!sourceModel || !targetModel) throw new Error('Invalid item type');

	// Serialize with trash and deletion without changing either item's edit timestamp.
	const [link] = await GraphLink.db.transaction(async (session) => {
		for (const [model, id, role] of [[sourceModel, data.source_id, 'Source'], [targetModel, data.target_id, 'Target']]) {
			const result = await model.updateOne({ _id: id, host_id: hostId, in_trash: { $ne: true } }, { $inc: { __v: 1 } }, { session, timestamps: false });
			if (!result.matchedCount) throw new Error(`${role} item not found`);
		}
		return GraphLink.create([{
			source_id: data.source_id,
			source_type: data.source_type,
			target_id: data.target_id,
			target_type: data.target_type,
			label: data.label || '',
			owner: userId,
			host_id: hostId,
		}], { session });
	});

	invalidateGraphCache(hostId).catch(() => {});
	audit.log({ action: 'create', resource: 'link', resource_id: link._id.toString(), user_id: userId, host_id: hostId, ...ctx });
	return link;
}

export async function deleteLink(hostId, linkId, ctx = {}) {
	const link = await GraphLink.findOneAndDelete({ _id: linkId, host_id: hostId });
	if (link) {
		invalidateGraphCache(hostId).catch(() => {});
		if (ctx.user_id) audit.log({ action: 'delete', resource: 'link', resource_id: linkId, host_id: hostId, ...ctx });
	}
	return link;
}

export async function getLinksForItem(hostId, itemId, pagination) {
	const query = GraphLink.find({
		host_id: hostId,
		$or: [{ source_id: itemId }, { target_id: itemId }],
	});
	if (!pagination) return query.lean();

	const { page = 1, limit = DEFAULT_LINK_LIMIT } = pagination;
	const links = await query.sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).lean();
	return { links: links.slice(0, limit), page, limit, has_more: links.length > limit };
}

export async function getConnectionsForItem(hostId, itemId) {
	// 1. Get manual links
	const manualLinks = await getLinksForItem(hostId, itemId);
	const manualIds = new Set();
	manualIds.add(itemId);
	for (const l of manualLinks) {
		manualIds.add(l.source_id.toString());
		manualIds.add(l.target_id.toString());
	}

	// 2. Find the item and its tags
	let item = null;
	let itemType = null;
	for (const [type, Model] of Object.entries(MODEL_MAP)) {
		item = await Model.findOne({ _id: itemId, host_id: hostId }).select('tags').lean();
		if (item) { itemType = type; break; }
	}

	// 3. Find tag-based connections (items sharing tags, excluding manual links)
	const tagConnections = [];
	if (item?.tags?.length) {
		const tagQuery = { host_id: hostId, tags: { $in: item.tags }, _id: { $ne: itemId }, in_trash: { $ne: true } };
		const [notes, memories, urls] = await Promise.all([
			Note.find(tagQuery).select('title tags').limit(50).lean(),
			Memory.find(tagQuery).select('title tags').limit(50).lean(),
			Url.find(tagQuery).select('title url tags').limit(50).lean(),
		]);
		for (const n of notes) {
			if (manualIds.has(n._id.toString())) continue;
			const shared = n.tags.filter(t => item.tags.includes(t));
			tagConnections.push({ id: n._id.toString(), type: 'notes', title: n.title, shared_tags: shared });
		}
		for (const m of memories) {
			if (manualIds.has(m._id.toString())) continue;
			const shared = m.tags.filter(t => item.tags.includes(t));
			tagConnections.push({ id: m._id.toString(), type: 'memory', title: m.title, shared_tags: shared });
		}
		for (const u of urls) {
			if (manualIds.has(u._id.toString())) continue;
			const shared = u.tags.filter(t => item.tags.includes(t));
			tagConnections.push({ id: u._id.toString(), type: 'urls', title: u.title || u.url, shared_tags: shared });
		}
	}

	return { links: manualLinks, tag_connections: tagConnections };
}

export async function removeLinksForItems(hostId, itemIds, session) {
	const ids = [...new Set((itemIds || []).map((itemId) => itemId?.toString ? itemId.toString() : String(itemId || '')).filter(Boolean))];
	if (!ids.length) return { acknowledged: true, deletedCount: 0 };

	const result = await GraphLink.deleteMany({
		host_id: hostId,
		$or: [{ source_id: { $in: ids } }, { target_id: { $in: ids } }],
	}, { session });
	if (!session && result.deletedCount > 0) {
		invalidateGraphCache(hostId).catch(() => {});
	}
	return result;
}

export async function removeLinksForItem(hostId, itemId, session) {
	return removeLinksForItems(hostId, [itemId], session);
}

// ---- Graph Data Assembly ----

async function listGraphNodes(hostId, type, projectId, nodeLimit) {
	const listOpts = {
		perPage: Math.min(250, nodeLimit),
		strict: true,
		filter_by: projectId ? `project_id:=${SearchFilters.exact(projectId)}` : undefined,
		include_fields: `id,title,tags,project_id,created_at${type === 'urls' ? ',url' : ''}`,
	};
	const first = await listDocuments(hostId, type, listOpts);
	const total = Number.isSafeInteger(first.found) && first.found >= 0 ? first.found : 0;
	const hits = [];
	const ids = new Set();
	let failed = false;
	function appendPage(result, offset) {
		const pageHits = Array.isArray(result.hits) ? result.hits : [];
		const expected = Math.min(listOpts.perPage, total - offset);
		if (result.search_cutoff || result.partial || result.found !== total || !Array.isArray(result.hits) || pageHits.length !== expected || (result.grouped_hits && result.grouped_hits.length !== pageHits.length)) failed = true;
		for (const hit of pageHits) {
			const id = hit?.document?.id;
			if (!id || ids.has(id)) {
				failed = true;
				continue;
			}
			ids.add(id);
			hits.push(hit);
		}
	}
	appendPage(first, 0);

	if (hits.length === listOpts.perPage && total > hits.length && nodeLimit > hits.length) {
		try {
			const second = await listDocuments(hostId, type, { ...listOpts, page: 2 });
			appendPage(second, listOpts.perPage);
		} catch (err) {
			failed = true;
			log.error({ err, collection: type, page: 2 }, 'Graph node listing failed');
		}
	}

	const nodes = hits.map(({ document: d }) => ({ id: d.id, name: d.title || d.url, type, tags: d.tags || [], project_id: d.project_id, created_at: d.created_at }));
	return { nodes, total, failed };
}

export async function getGraphData(hostId, options = {}) {
	const { projectId, includeTags = true, includeSemantic = false, semanticThreshold = SEMANTIC_THRESHOLD, mcp = false } = options;
	const nodeLimit = mcp ? Math.min(MAX_MCP_NODES, Math.max(1, Math.trunc(options.node_limit) || MAX_MCP_NODES)) : MAX_NODES;
	const edgeLimit = mcp ? Math.min(MAX_MCP_EDGES, Math.max(1, Math.trunc(options.edge_limit) || MAX_MCP_EDGES)) : Infinity;
	const failedSources = new Set();
	const collections = await Promise.all(GRAPH_NODE_TYPES.map(async (type) => {
		try {
			return await listGraphNodes(hostId, type, projectId, nodeLimit);
		} catch (err) {
			log.error({ err, collection: type }, 'Graph node listing failed');
			return { nodes: [], total: 0, failed: true };
		}
	}));
	for (const [index, collection] of collections.entries()) {
		if (collection.failed) failedSources.add(GRAPH_NODE_TYPES[index]);
	}

	const nodes = [];
	for (let index = 0; index < nodeLimit && nodes.length < nodeLimit; index++) {
		let added = false;
		for (const collection of collections) {
			if (!collection.nodes[index]) continue;
			nodes.push(collection.nodes[index]);
			added = true;
			if (nodes.length === nodeLimit) break;
		}
		if (!added) break;
	}

	const edges = [];
	let edgesTruncated = false;
	function appendEdges(batch) {
		const remaining = edgeLimit - edges.length;
		if (batch.length > remaining) edgesTruncated = true;
		for (const edge of batch.slice(0, remaining)) edges.push(edge);
	}

	const nodesById = new Map(nodes.map((node) => [node.id, node]));
	if (nodes.length) {
		const ids = [...nodesById.keys()];
		try {
			const filter = { host_id: hostId, source_id: { $in: ids }, target_id: { $in: ids } };
			if (mcp) {
				const types = GRAPH_NODE_TYPES.map((type) => ({ type, ids: nodes.filter((node) => node.type === type).map((node) => node.id) }));
				filter.$and = ['source', 'target'].map((end) => ({
					$or: types.filter((group) => group.ids.length).map(({ type, ids }) => ({ [`${end}_type`]: type, [`${end}_id`]: { $in: ids } })),
				}));
			}
			const query = GraphLink.find(filter);
			if (mcp) query.select('source_id source_type target_id target_type label').sort({ source_id: 1, target_id: 1 }).limit(edgeLimit + 1);
			const links = await query.lean();
			appendEdges(links.flatMap((link) => {
				const source = link.source_id.toString();
				const target = link.target_id.toString();
				if (nodesById.get(source)?.type !== link.source_type || nodesById.get(target)?.type !== link.target_type) return [];
				return [{ id: link._id.toString(), source, target, source_type: link.source_type, target_type: link.target_type, label: link.label || '', edge_type: 'manual' }];
			}));
		} catch (err) {
			failedSources.add('manual_links');
			log.error({ err }, 'Graph link listing failed');
		}
	}

	const knownTotal = collections.reduce((total, collection) => total + collection.total, 0);
	const nodesTruncated = knownTotal > nodeLimit;
	const totalNodes = collections.some((collection) => collection.failed) ? null : knownTotal;
	let tagsTruncated = false;
	let semanticTruncated = false;
	const scope = `graph:${hostId}`;
	const nodeKey = createHash('sha256').update(JSON.stringify(nodes)).digest('hex');
	if (includeTags && nodes.length) {
		const cacheKey = `graph:tags:v2:${hostId}:${nodeKey}${mcp ? ':' + edgeLimit : ''}`;
		let tags = await cacheGet(cacheKey, { scope });
		if (!tags) {
			tags = computeTagEdges(nodes, edgeLimit);
			await cacheSet(cacheKey, tags, CACHE_TTL, { scope });
		}
		appendEdges(tags.edges);
		edgesTruncated ||= Boolean(tags.edgeCapReached);
		tagsTruncated = tags.truncated;
	}
	if (includeSemantic && nodes.length && edges.length >= edgeLimit) {
		// Manual links and tag matches already occupy every response slot.
		semanticTruncated = true;
		edgesTruncated = true;
	} else if (includeSemantic && nodes.length) {
		const cacheKey = `graph:semantic:v2:${hostId}:${nodeKey}:${semanticThreshold}`;
		let semantic = await cacheGet(cacheKey, { scope });
		if (!semantic) {
			semantic = await computeSemanticEdges(hostId, nodes, nodesById, semanticThreshold);
			if (!semantic.failures.length) await cacheSet(cacheKey, semantic, CACHE_TTL, { scope });
		}
		for (const failure of semantic.failures) failedSources.add(failure);
		appendEdges(semantic.edges);
		semanticTruncated = semantic.truncated;
	}

	return {
		nodes,
		edges,
		metadata: {
			partial: failedSources.size > 0,
			failed_sources: [...failedSources],
			truncated: nodesTruncated || tagsTruncated || semanticTruncated || edgesTruncated,
			node_limit: nodeLimit,
			total_nodes: totalNodes,
			nodes_truncated: nodesTruncated,
			tags_truncated: tagsTruncated,
			semantic_truncated: semanticTruncated,
			...(mcp ? { edge_limit: edgeLimit, edges_truncated: edgesTruncated } : {}),
		},
	};
}

// ---- Tag edge computation ----

function computeTagEdges(nodes, edgeLimit) {
	const tagMap = new Map();
	for (const node of nodes) {
		if (!node.project_id) continue;
		for (const tag of new Set(node.tags)) {
			if (!tag) continue;
			const key = JSON.stringify([node.project_id, tag]);
			if (!tagMap.has(key)) tagMap.set(key, { tag, ids: [] });
			tagMap.get(key).ids.push(node.id);
		}
	}

	const edges = [];
	const seen = new Set();
	const truncated = [...tagMap.values()].some(({ ids }) => ids.length > 20);
	for (const { tag, ids } of tagMap.values()) {
		// Bound the number of nodes participating in each project's tag.
		const maxNodes = Math.min(ids.length, 20);
		for (let i = 0; i < maxNodes; i++) {
			for (let j = i + 1; j < maxNodes; j++) {
				const key = [ids[i], ids[j]].sort().join('-');
				if (seen.has(key)) continue;
				if (edges.length === edgeLimit) return { edges, truncated, edgeCapReached: true };
				seen.add(key);
				edges.push({ source: ids[i], target: ids[j], label: tag, edge_type: 'tag' });
			}
		}
	}

	return { edges, truncated };
}

// ---- Semantic similarity computation ----

async function computeSemanticEdges(hostId, nodes, nodesById, threshold) {
	const edges = [];
	const seen = new Set();
	const failures = new Set();

	// A search returns at most four candidates. Limit the number of searches.
	const eligible = nodes.filter((node) => node.project_id);
	let truncated = eligible.length > SEMANTIC_SAMPLE_SIZE;
	const sample = eligible.slice(0, SEMANTIC_SAMPLE_SIZE);
	const outcomes = await searchGraphSimilarity(hostId, sample);
	for (const [index, node] of sample.entries()) {
		try {
			const { result: results, error } = outcomes[index];
			if (error) throw error;

			if (results.found > results.hits?.length) truncated = true;
			for (const hit of (results.hits || [])) {
				const targetId = hit.document.id;
				const target = nodesById.get(targetId);
				if (targetId === node.id || target?.type !== node.type || target.project_id !== node.project_id) continue;

				// Embedding-only search returns cosine distance; convert to a similarity score.
				const score = hit.vector_distance != null
					? 1 - hit.vector_distance
					: (hit.text_match_info?.score || hit.hybrid_search_info?.rank_fusion_score || 0);
				if (score < threshold) continue;

				const key = [node.id, targetId].sort().join('-');
				if (seen.has(key)) continue;
				seen.add(key);
				edges.push({ source: node.id, target: targetId, label: 'similarity', edge_type: 'semantic', score });
			}
		} catch (err) {
			const source = `semantic:${node.type}`;
			if (!failures.has(source)) log.error({ err, collection: node.type }, 'Graph semantic search failed');
			failures.add(source);
		}
	}

	return { edges, failures: [...failures], truncated };
}

// ---- Cache invalidation ----

export async function invalidateGraphCache(hostId) {
	await cacheInvalidateScope(`graph:${hostId}`);
}

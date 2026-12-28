import { createHash } from 'node:crypto';
import { retryAfterSeconds } from './errors.js';
import { MCP_RETRIEVAL_VERSION } from '../tools/retrieval.js';

// Cache only an ID. Never cache credential validation or feature access.
export function createBootstrap({ limit = 1024, ttlMs = Number(process.env.MCP_BOOTSTRAP_TTL_MS) || 600_000 } = {}) {
	const cache = new Map();
	return async (api, { projectId, cacheKey, needsProject = true } = {}) => {
		const needsDefault = needsProject && !projectId;
		const key = needsDefault && cacheKey ? createHash('sha256').update(cacheKey).digest('hex') : null;
		const cached = key && cache.get(key);
		const cacheHit = Boolean(cached && cached.expires > Date.now());
		const lookup = needsDefault && !cacheHit;
		const { features, default_project_id, mcp_retrieval_version } = await api.get(lookup ? '/features?default_project=1' : '/features');
		let defaultProjectId = projectId || (cacheHit ? cached.id : default_project_id);
		if (lookup && default_project_id === undefined) {
			const { projects } = await api.get('/projects');
			defaultProjectId = projects?.find((project) => project.is_default)?._id;
		}
		if (needsDefault && !defaultProjectId) throw new Error('No default project found. Specify a project ID.');
		if (lookup && key) {
			const now = Date.now();
			cache.delete(key);
			for (const [oldest, entry] of cache) {
				if (entry.expires > now && cache.size < limit) break;
				cache.delete(oldest);
			}
			cache.set(key, { id: defaultProjectId, expires: now + ttlMs });
		}
		return { defaultProjectId, ...(features?.task_checkpoints === true ? { checkpointFeatureEnabled: true } : {}), projectActivityFeatureEnabled: features?.project_activity === true, retrievalVersion: Number.isInteger(mcp_retrieval_version) ? Math.min(MCP_RETRIEVAL_VERSION, Math.max(0, mcp_retrieval_version)) : 0, emailFeatureEnabled: features?.email_ingest !== false, gitSyncFeatureEnabled: features?.git_sync !== false, cacheHit };
	};
}

export function sendRequestError(res, err) {
	if (err.status === 401) return res.status(401).json({ error: 'Invalid access token' });
	if (err.status === 403) return res.status(403).json({ error: 'Access denied' });
	if (err.status !== 429) return res.status(500).json({ error: 'Internal server error' });
	const delay = retryAfterSeconds(err.retryAfter);
	res.setHeader('Retry-After', String(delay));
	return res.status(429).json({ error: 'Rate limit exceeded. Wait before retrying.', code: 'rate_limited', retry_after_seconds: delay });
}

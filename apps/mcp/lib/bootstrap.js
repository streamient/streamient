import { createHash } from 'node:crypto';

// Cache only an ID. Never cache credential validation or feature access.
export function createBootstrap({ limit = 1024, ttlMs = Number(process.env.MCP_BOOTSTRAP_TTL_MS) || 600_000 } = {}) {
	const cache = new Map();
	return async (api, { projectId, cacheKey, needsProject = true } = {}) => {
		const needsDefault = needsProject && !projectId;
		const key = needsDefault && cacheKey ? createHash('sha256').update(cacheKey).digest('hex') : null;
		const cached = key && cache.get(key);
		const cacheHit = Boolean(cached && cached.expires > Date.now());
		const lookup = needsDefault && !cacheHit;
		const { features, default_project_id } = await api.get(lookup ? '/features?default_project=1' : '/features');
		const defaultProjectId = projectId || (cacheHit ? cached.id : default_project_id);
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
		return { defaultProjectId, emailFeatureEnabled: features?.email_ingest !== false, gitSyncFeatureEnabled: features?.git_sync !== false, cacheHit };
	};
}

export function sendRequestError(res, err) {
	if (err.status === 401) return res.status(401).json({ error: 'Invalid access token' });
	if (err.status === 403) return res.status(403).json({ error: 'Access denied' });
	if (err.status !== 429) return res.status(500).json({ error: 'Internal server error' });
	if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
	return res.status(429).json({ error: 'Rate limit exceeded. Please slow down and try again later.' });
}

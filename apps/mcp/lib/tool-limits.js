const READ_ONLY_RETRIEVAL_TOOL_NAMES = new Set([
	'search_knowledge',
	'search_notes',
	'recall_memory',
	'search_memory',
	'search_urls',
	'search_emails',
]);

const HEAVY_TOOL_NAMES = new Set([
	'chat',
	'ingest_email',
	'trigger_git_sync',
]);

const HEAVY_TOOL_PATTERNS = [
	/^search_/,
	/_search$/,
	/^bulk_/,
	/^delete_/,
	/_delete_/,
	/^remove_/,
	/_remove_/,
	/trash/,
];

export function isHeavyToolName(toolName) {
	if (READ_ONLY_RETRIEVAL_TOOL_NAMES.has(toolName)) return false;
	return HEAVY_TOOL_NAMES.has(toolName) || HEAVY_TOOL_PATTERNS.some((pattern) => pattern.test(toolName));
}

export function buildToolLimitResult(toolName, error) {
	return {
		content: [{
			type: 'text',
			text: JSON.stringify({ success: false, error, tool: toolName }, null, 2),
		}],
		isError: true,
	};
}

export function getBooleanEnv(name, fallback) {
	const value = process.env[name];
	if (value === undefined || value === null || value === '') {
		if (fallback !== undefined) return fallback;
		throw new Error(`McpRateLimit.getConfig(), missing required env '${name}'`);
	}
	return !['false', '0', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

export function getIntegerEnv(name, options = {}) {
	const value = process.env[name];
	if (value === undefined || value === null || value === '') {
		if (options.fallback !== undefined) return options.fallback;
		throw new Error(`McpRateLimit.getConfig(), missing required env '${name}'`);
	}

	const normalizedValue = String(value).trim();
	const min = typeof options.min === 'number' ? options.min : 0;
	if (!/^\d+$/.test(normalizedValue)) {
		throw new Error(`McpRateLimit.getConfig(), env '${name}' must be an integer >= ${min}`);
	}

	const parsed = Number(normalizedValue);
	if (!Number.isSafeInteger(parsed) || parsed < min) {
		throw new Error(`McpRateLimit.getConfig(), env '${name}' must be an integer >= ${min}`);
	}
	return parsed;
}

// One credential per local process. Match the hosted tool defaults without
// loading the hosted HTTP middleware, MongoDB coordinator or Memcached.
export function createStdioLimiter() {
	if (!getBooleanEnv('MCP_RATE_LIMIT_ENABLED', true)) return async ({ run }) => run();
	const windowMs = getIntegerEnv('MCP_RATE_LIMIT_WINDOW_MS', { min: 1, fallback: 60_000 });
	const heavyLimit = getIntegerEnv('MCP_HEAVY_TOOL_PER_MINUTE', { fallback: 30 });
	const limits = { normal: getIntegerEnv('MCP_TOOL_CONCURRENCY', { fallback: 3 }), heavy: getIntegerEnv('MCP_HEAVY_TOOL_CONCURRENCY', { fallback: 1 }) };
	let resetAt = 0;
	let heavyCalls = 0;
	const active = { heavy: 0, normal: 0 };
	return async ({ toolName, run }) => {
		const heavy = isHeavyToolName(toolName);
		const bucket = heavy ? 'heavy' : 'normal';
		if (heavy) {
			const now = Date.now();
			if (now >= resetAt) {
				resetAt = now + windowMs;
				heavyCalls = 0;
			}
			if (++heavyCalls > heavyLimit) return buildToolLimitResult(toolName, 'Rate limit exceeded. Please slow down and try again later.');
		}
		if (active[bucket] >= limits[bucket]) return buildToolLimitResult(toolName, 'Too many concurrent MCP tool calls. Please wait and try again.');
		active[bucket]++;
		try {
			return await run();
		} finally {
			active[bucket]--;
		}
	};
}

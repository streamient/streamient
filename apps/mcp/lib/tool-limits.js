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

// One credential per local process. Match the hosted tool defaults without
// loading the hosted HTTP middleware, MongoDB coordinator or Memcached.
export function createStdioLimiter() {
	let resetAt = 0;
	let heavyCalls = 0;
	const active = { heavy: 0, normal: 0 };
	return async ({ toolName, run }) => {
		const heavy = isHeavyToolName(toolName);
		const bucket = heavy ? 'heavy' : 'normal';
		if (heavy) {
			const now = Date.now();
			if (now >= resetAt) {
				resetAt = now + 60_000;
				heavyCalls = 0;
			}
			if (++heavyCalls > 30) return buildToolLimitResult(toolName, 'Rate limit exceeded. Please slow down and try again later.');
		}
		if (active[bucket] >= (heavy ? 1 : 3)) return buildToolLimitResult(toolName, 'Too many concurrent MCP tool calls. Please wait and try again.');
		active[bucket]++;
		try {
			return await run();
		} finally {
			active[bucket]--;
		}
	};
}

function parseNonNegativeNumberEnv(name, fallback) {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function buildTypesenseRetryConfig() {
	return {
		numRetries: parseNonNegativeNumberEnv('TYPESENSE_NUM_RETRIES', 3),
		retryIntervalSeconds: parseNonNegativeNumberEnv('TYPESENSE_RETRY_INTERVAL_SECONDS', 1),
		healthcheckIntervalSeconds: parseNonNegativeNumberEnv('TYPESENSE_HEALTHCHECK_INTERVAL_SECONDS', 2),
	};
}

function parseTypesenseConfig() {
	const connectionTimeoutSeconds = Number(process.env.TYPESENSE_CONNECTION_TIMEOUT_SECONDS) || 30;
	const retryConfig = buildTypesenseRetryConfig();
	// Per-product collection prefix (st_/mt_/mg_) so multiple products can share
	// one Typesense cluster. Set TYPESENSE_COLLECTION_PREFIX="" to disable.
	const collectionPrefix = (process.env.TYPESENSE_COLLECTION_PREFIX ?? 'st').trim();
	let nodesEnv = (process.env.TYPESENSE_NODES || '').trim();
	// Strip wrapping single or double quotes (some orchestrators add them)
	if ((nodesEnv.startsWith("'") && nodesEnv.endsWith("'")) || (nodesEnv.startsWith('"') && nodesEnv.endsWith('"') && nodesEnv[1] !== '{')) {
		nodesEnv = nodesEnv.slice(1, -1);
	}
	if (nodesEnv) {
		try {
			const parsed = JSON.parse(nodesEnv);
			if (!parsed.nodes || !Array.isArray(parsed.nodes)) {
				throw new Error('TYPESENSE_NODES must include a "nodes" array');
			}
			return {
				...retryConfig,
				connectionTimeoutSeconds,
				...parsed,
				collectionPrefix,
			};
		} catch (err) {
			console.error('Invalid TYPESENSE_NODES JSON:', err.message);
			console.error('TYPESENSE_NODES raw value:', JSON.stringify(nodesEnv));
			process.exit(1);
		}
	}
	return {
		...retryConfig,
		nodes: [
			{
				host: process.env.TYPESENSE_HOST || 'localhost',
				port: parseInt(process.env.TYPESENSE_PORT, 10) || 8108,
				protocol: 'http',
			},
		],
		apiKey: process.env.TYPESENSE_API_KEY || 'streamient-dev-key',
		connectionTimeoutSeconds,
		collectionPrefix,
	};
}

function parseMemcachedServers() {
	return [...new Set(String(process.env.MEMCACHED_SERVERS || 'localhost:11211').split(',').map(value => value.trim()).filter(Boolean))];
}

export function resolveSocketIOConfig(env = process.env, defaults = {}) {
	const adapter = String(env.SOCKET_IO_ADAPTER || defaults.adapter || 'mongodb').trim().toLowerCase();
	if (!['memory', 'mongodb'].includes(adapter)) {
		throw new Error('SOCKET_IO_ADAPTER must be memory or mongodb');
	}
	return {
		adapter,
		mongoUrl: String(env.SOCKET_IO_MONGO_URL || defaults.mongoUri || '').trim(),
	};
}

export function isHostedHostname(hostname) {
	if (!hostname) return false;
	const normalized = hostname.toLowerCase();
	// Hosted (SaaS) hostnames. Local dev: app.s.lan = hosted edition, while bare
	// k.lan is the plain (self-hosted) dev. app.streamient.local is a legacy alias.
	return normalized === 'app.streamient.local'
		|| normalized === 'app.s.lan'
		|| normalized === 's.n.lan'
		|| normalized === 'app.s.mac.lan'
		|| normalized === 'streamient.com' || normalized.endsWith('.streamient.com')
		|| normalized === 'streamient.eu' || normalized.endsWith('.streamient.eu');
}

export function isHostedAppUrl(appUrl) {
	try {
		return isHostedHostname(new URL(appUrl).hostname);
	} catch {
		return false;
	}
}

// Per-request hosted detection from the request's Host (or X-Forwarded-Host behind
// a proxy). Lets one dev instance serve a self-hosted host (k.lan) and a hosted
// host (app.s.lan). Falls back to the X-Forwarded-Host header when proxied.
export function resolveRequestHosted(req) {
	if (!req) return false;
	// MCP calls the hosted API through an internal service hostname.
	if (config.isHosted && /^\/api\/v1(?:\/|$)/i.test(req.path)) return true;
	const forwarded = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
	const host = forwarded || req.headers?.host || req.hostname || '';
	const hostname = String(host).split(':')[0];
	return isHostedHostname(hostname);
}

// Integer limit from env with a default; an explicit "0" means unlimited/off,
// so `parseInt(x, 10) || fallback` would be wrong here.
function parseLimitEnv(value, fallback) {
	if (value === undefined || value === null || value === '') return fallback;
	const parsed = parseInt(value, 10);
	return Number.isNaN(parsed) || parsed < 0 ? fallback : parsed;
}

export function parseSmtpServersFromEnv(env = process.env) {
	const defaultFrom = env.SMTP_FROM || 'noreply@localhost';
	const serversEnv = (env.SMTP_SERVERS || '').trim();
	if (serversEnv) {
		try {
			const parsed = JSON.parse(serversEnv);
			if (!Array.isArray(parsed)) {
				throw new Error('SMTP_SERVERS must be a JSON array');
			}
			return parsed
				.map((server, index) => {
					if (!server.host) {
						throw new Error(`SMTP_SERVERS[${index}].host is required`);
					}
					const port = parseInt(server.port, 10) || 587;
					return {
						name: server.name || `smtp-${index + 1}`,
						host: server.host,
						port,
						secure: server.secure !== undefined ? Boolean(server.secure) : port === 465,
						user: server.user || '',
						pass: server.pass || '',
						from: server.from || defaultFrom,
					};
				})
				.filter((server) => server.host);
		} catch (err) {
			console.error('Invalid SMTP_SERVERS JSON:', err.message);
			console.error('SMTP_SERVERS raw value:', JSON.stringify(serversEnv));
			process.exit(1);
		}
	}

	if (!env.SMTP_HOST) return [];
	const port = parseInt(env.SMTP_PORT, 10) || 587;
	return [{
		name: 'smtp-1',
		host: env.SMTP_HOST,
		port,
		secure: port === 465,
		user: env.SMTP_USER || '',
		pass: env.SMTP_PASS || '',
		from: defaultFrom,
	}];
}

const smtpServers = parseSmtpServersFromEnv();
const primarySmtp = smtpServers[0] || {};
const appUrl = process.env.APP_URL || 'http://localhost:3000';
const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/streamient?replicaSet=rs0';
const chatAiProvider = process.env.CHAT_AI_MODEL_PROVIDER || 'openai';
const nlSearchProvider = process.env.NL_SEARCH_MODEL_PROVIDER || 'openai';
const tsConversationProvider = process.env.TS_CONVERSATION_MODEL_PROVIDER || 'openai';

function getDefaultLlmModel(provider, purpose) {
	if (provider === 'openai') return purpose === 'chat' ? 'gpt-6.1-terra' : 'gpt-6-luna';
	if (provider !== 'google') return '';
	return purpose === 'chat' ? 'gemini-3.6-flash' : 'gemini-3.5-flash-lite';
}

function getAppUrlHostname(value) {
	try {
		return new URL(value).hostname;
	} catch {
		return '';
	}
}

const config = {
	env: process.env.NODE_ENV || 'development',
	port: parseInt(process.env.PORT, 10) || 3000,
	mongoUri,
	mongoOptions: { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } },
	memcachedServers: parseMemcachedServers(),
	socketIO: resolveSocketIOConfig(process.env, { mongoUri }),
	socketEmitDelay: parseNonNegativeNumberEnv('SOCKET_EMIT_DELAY', 0),
	sessionSecret: process.env.SESSION_SECRET || 'change-me',
	jwtSecret: process.env.JWT_SECRET || 'change-me',
	appUrl,
	// Deployment-level default (used outside HTTP requests — schedulers, services).
	// Per-request hosted detection (req.isHosted) is derived from the Host header;
	// see resolveRequestHosted / the middleware in app.js.
	isHosted: isHostedAppUrl(appUrl),
	mcpBaseUrl: (process.env.MCP_BASE_URL || 'http://localhost:3002').replace(/\/$/, ''),
	wsUrl: process.env.WS_URL || '',

	typesense: parseTypesenseConfig(),

	smtp: {
		host: primarySmtp.host || '',
		port: primarySmtp.port || 587,
		user: primarySmtp.user || '',
		pass: primarySmtp.pass || '',
		from: primarySmtp.from || process.env.SMTP_FROM || 'noreply@localhost',
		servers: smtpServers,
	},
	emailForwardDomain: process.env.EMAIL_FORWARD_DOMAIN || '',
	whiteLabel: {
		assetsDir: process.env.WHITE_LABEL_ASSETS_DIR || 'assets/white-label',
		cnameTarget: process.env.WHITE_LABEL_CNAME_TARGET || getAppUrlHostname(appUrl),
		enforceCustomDomains: process.env.WHITE_LABEL_ENFORCE_CUSTOM_DOMAINS
			? process.env.WHITE_LABEL_ENFORCE_CUSTOM_DOMAINS === 'true'
			: (process.env.NODE_ENV === 'production' && isHostedAppUrl(appUrl)),
		cloudflare: {
			apiToken: process.env.CLOUDFLARE_API_TOKEN || '',
			zoneId: process.env.CLOUDFLARE_ZONE_ID || '',
		},
	},

	llm: {
		// Main conversational model (richer, for analysis & actions)
		chatModel: process.env.CHAT_AI_MODEL || getDefaultLlmModel(chatAiProvider, 'chat'),
		chatProvider: chatAiProvider,
		chatThinkingLevel: process.env.CHAT_AI_THINKING_LEVEL || (chatAiProvider === 'google' ? 'minimal' : ''),
		// Lightweight model for intent classification & query extraction
		nlSearchModel: process.env.NL_SEARCH_MODEL || getDefaultLlmModel(nlSearchProvider, 'nlSearch'),
		nlSearchProvider,
		nlSearchThinkingLevel: process.env.NL_SEARCH_THINKING_LEVEL || (nlSearchProvider === 'google' ? 'minimal' : ''),
		// Typesense conversation model
		tsConversationModel: process.env.TS_CONVERSATION_MODEL || getDefaultLlmModel(tsConversationProvider, 'conversation'),
		tsConversationProvider,
		// API keys per provider
		googleApiKey: process.env.GOOGLE_API_KEY || '',
		openaiApiKey: process.env.OPENAI_API_KEY || '',
		// Per-provider default model — the fallback when a purpose-specific model
		// (chat/nlSearch/tsConversation) is unset, and the model used for BYO key
		// verification and provider fallback. Override per deployment via env.
		openaiModel: process.env.OPENAI_MODEL || 'gpt-6-luna',
		googleModel: process.env.GOOGLE_MODEL || 'gemini-3.6-flash',
		// Managed (platform-key) model matrix per plan — applies to hosted
		// tenants without a BYO key. BYOK tenants and self-hosted installs keep
		// the deployment-global chatModel/nlSearchModel/tsConversationModel above.
		planModels: {
			free: {
				provider: process.env.FREE_AI_MODEL_PROVIDER || 'openai',
				chatProvider: process.env.FREE_CHAT_AI_MODEL_PROVIDER || process.env.FREE_AI_MODEL_PROVIDER || 'openai',
				nlSearchProvider: process.env.FREE_NL_SEARCH_MODEL_PROVIDER || process.env.FREE_AI_MODEL_PROVIDER || 'openai',
				conversationProvider: process.env.FREE_TS_CONVERSATION_MODEL_PROVIDER || process.env.FREE_AI_MODEL_PROVIDER || 'openai',
				chat: process.env.FREE_CHAT_AI_MODEL || 'gpt-6-luna',
				nlSearch: process.env.FREE_NL_SEARCH_MODEL || 'gpt-6-luna',
				conversation: process.env.FREE_TS_CONVERSATION_MODEL || 'gpt-6-luna',
			},
			pro: {
				provider: process.env.PRO_AI_MODEL_PROVIDER || 'openai',
				chatProvider: process.env.PRO_CHAT_AI_MODEL_PROVIDER || process.env.PRO_AI_MODEL_PROVIDER || 'openai',
				nlSearchProvider: process.env.PRO_NL_SEARCH_MODEL_PROVIDER || process.env.PRO_AI_MODEL_PROVIDER || 'openai',
				conversationProvider: process.env.PRO_TS_CONVERSATION_MODEL_PROVIDER || process.env.PRO_AI_MODEL_PROVIDER || 'openai',
				chat: process.env.PRO_CHAT_AI_MODEL || 'gpt-6.1-terra',
				nlSearch: process.env.PRO_NL_SEARCH_MODEL || 'gpt-6-luna',
				conversation: process.env.PRO_TS_CONVERSATION_MODEL || 'gpt-6-luna',
				chatThinkingLevel: process.env.PRO_CHAT_AI_THINKING_LEVEL || '',
				nlSearchThinkingLevel: process.env.PRO_NL_SEARCH_THINKING_LEVEL || '',
			},
		},
	},

	// Defaults for stored tenant limits. Runtime enforcement reads the tenant;
	// Stripe transitions replace plan defaults and retain custom limits. 0 = unlimited.
	plans: {
		free: { aiDaily: parseLimitEnv(process.env.FREE_AI_DAILY_LIMIT, 25) },
		pro: { aiDaily: 100, month: 15, year: 150 },
		team: { aiDaily: 300, month: 45, year: 450 },
	},

	// Defaults for new tenants and missing-field backfills. 0 = unlimited.
	planLimits: {
		free: { projects: 1, users: 1 },
		pro: { projects: 10, users: 3 },
		team: { projects: 0, users: 0 },
	},

	stripe: {
		currency: (process.env.APP_LOCATION || process.env.STREAMIENT_APP_LOCATION || 'us').toLowerCase() === 'eu' ? 'eur' : 'usd',
		secretKey: process.env.STRIPE_SECRET_KEY || '',
		webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
		proPriceId: process.env.STRIPE_PRO_PRICE_ID || '',
		freePriceId: process.env.STRIPE_FREE_PRICE_ID || '',
		portalConfigId: process.env.STRIPE_PORTAL_CONFIG_ID || '',
	},

	openpanel: {
		enabled: process.env.ENABLE_OPENPANEL === 'true',
		clientId: process.env.OPENPANEL_CLIENT_ID || '',
		clientSecret: process.env.OPENPANEL_CLIENT_SECRET || '',
		apiUrl: process.env.OPENPANEL_API_URL || '',
	},

	sysadmin: {
		email: process.env.SYSADMIN_EMAIL || '',
		password: process.env.SYSADMIN_PASSWORD || '',
	},

	hyperdx: {
		enabled: !!process.env.HYPERDX_API_KEY,
		apiKey: process.env.HYPERDX_API_KEY || '',
		browserUrl: process.env.HYPERDX_BROWSER_URL || '',
		service: 'streamient',
	},

	gitEncryptionKey: process.env.GIT_ENCRYPTION_KEY || '',
	productUpdates: {
		ghostBaseUrl: 'https://streamient.com',
		contentApiKey: process.env.STREAMIENT_GHOST_CONTENT_API_KEY || '',
	},
	obsidian: {
		enabled: process.env.OBSIDIAN_SYNC_ENABLED === 'true',
		vaultsDir: process.env.OBSIDIAN_VAULTS_DIR || 'assets/obsidian-vaults',
		encryptionKey: process.env.OBSIDIAN_VAULT_ENCRYPTION_KEY || '',
		maxFileBytes: parseLimitEnv(process.env.OBSIDIAN_SYNC_MAX_FILE_BYTES, 200_000_000),
		maxVaultBytes: parseLimitEnv(process.env.OBSIDIAN_SYNC_MAX_VAULT_BYTES, 10_000_000_000),
	},

	screenshotUrl: process.env.SCREENSHOT_URL || '',
	screenshotSecret: process.env.SCREENSHOT_SECRET || 'change-me-screenshot-secret',
};

export function getPlanLlmConfig(plan, purpose = 'chat') {
	const planModels = config.llm.planModels[plan] || {};
	return {
		provider: planModels[`${purpose}Provider`] || planModels.provider || 'google',
		model: planModels[purpose] || '',
		thinkingLevel: planModels[`${purpose}ThinkingLevel`] || '',
	};
}

export default config;

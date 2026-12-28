import { assertTenantAvailable } from './modules/tenancy.js';
import express from 'express';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import './modules/process_env.js';
import config from './config.js';
import { connectDB } from './db.js';
import { setupSocketIO } from './modules/socket.js';
import { initTypesense } from './modules/typesense.js';
import { initCache } from './modules/cache.js';
import { resolveTenant, backfillStarterPlan, backfillTenantLimits, migrateFreeUserLimit, migrateUnlimitedPlan } from './modules/tenancy.js';
import { resolveRequestHosted } from './config.js';
import { installIconLocals } from './modules/icons.js';
import managani from './modules/managani.js';

import { createApiAuthFailureLimiter, createApiLimiters } from './middleware/rate_limit.js';
import securityHeaders from './middleware/security_headers.js';
import { requireAuth } from './middleware/auth.js';
import { browserCsrfProtection } from './middleware/csrf.js';
import { isSessionRevoked, publicSessionId } from './services/user_session_service.js';
import { verifyScreenshotSignature, resolveScreenshotPath } from './modules/screenshot.js';
import swaggerUi from 'swagger-ui-express';
import swaggerSpec from './swagger.js';
import * as OtelRuntime from './modules/otel_runtime.js';
import { createLogger, getPinoMiddleware } from './modules/logger.js';
import authRoutes from './routes/auth.js';
import oauthRoutes from './routes/oauth.js';
import apiRoutes from './routes/api.js';
import webRoutes, { signupSession } from './routes/web.js';
import adminRoutes from './routes/admin.js';
import billingRoutes, { billingWebhook } from './routes/billing.js';
import healthRoutes from './routes/health.js';
import importRoutes from './routes/import.js';
import { backfillGitSyncMode } from './services/git_sync_service.js';
import { backfillTypesenseTrashFields } from './services/typesense_backfill_service.js';
import { getWhiteLabelAssetsDir, resolveWhiteLabelRequest } from './services/white_label_service.js';
import { getAuthAssetUrl, getRandomAuthBackgroundUrl, preloadAuthAssets, preloadAuthBackgrounds, serveAuthAsset } from './services/auth_asset_service.js';
import { hasStreamientDemoSessionEntry } from './services/streamient_demo_service.js';
import { backfillProductUpdatesSeenAt } from './services/product_update_service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SERVER_MODE = process.env.SERVER_MODE || 'app';

const log = createLogger('app');

const app = express();

app.disable('x-powered-by');
app.use(securityHeaders);

// Health check — mounted before everything so monitoring tools need no auth/session
app.use('/health', healthRoutes);

var _90_days_in_ms = 90 * 24 * 60 * 60 * 1000;

const sessionStore = MongoStore.create({
	'mongoUrl': config.mongoUri,
	'mongoOptions': config.mongoOptions,
	'collectionName': 'sessions',
	// Store TTL/touchAfter use seconds; cookie maxAge uses milliseconds.
	'ttl': _90_days_in_ms / 1000,
	'touchAfter': 60,
	'createTTLIndex': true,
});
// Validate and return the current session atomically; a lagging replica must not lose a fresh login.
sessionStore.get = async (sid, callback) => {
	try {
		if (await isSessionRevoked(publicSessionId(sid))) return sessionStore.destroy(sid, () => callback(null, null));
		const row = await (await sessionStore.collectionP).findOneAndUpdate({ _id: sid, $or: [{ expires: { $exists: false } }, { expires: { $gt: new Date() } }] }, { $set: { _id: sid } }, { returnDocument: 'after' });
		const value = row ? sessionStore.transformFunctions.unserialize(row.session) : null;
		if (value && row.lastModified) value.lastModified = row.lastModified;
		callback(null, value);
	} catch (err) { callback(err); }
};

const sessionMiddleware = session({
	'secret': config.sessionSecret,
	'resave': false,
	'saveUninitialized': false,
	'proxy': process.env.NODE_ENV === 'production' ? true : false,
	'store': sessionStore,
	'cookie': {
		'maxAge': _90_days_in_ms,
		'sameSite': process.env.NODE_ENV === 'production' ? 'None' : 'Lax',
		'secure': process.env.NODE_ENV === 'production' ? true : false 
	},
});

if (SERVER_MODE === 'app') {

app.set('view engine', 'pug');
app.set('views', path.join(__dirname, 'views'));

// Make OpenPanel config available to all templates
app.locals.openpanel = config.openpanel;
app.locals.hyperdx = config.hyperdx;
installIconLocals(app);

// Cache-busting build ID — embedded in static asset paths: /static/v-{hash}/...
try {
    app.locals.v = fs.readFileSync(path.join(__dirname, 'public', 'build-id'), 'utf8').trim();
} catch {
    app.locals.v = Date.now().toString(36);
}

// Public email ingest uses its recipient capability, never cookie authentication, and parses raw payloads before JSON.
app.use('/import', importRoutes);

const mobileOrigins = new Set([
	'capacitor://localhost',
	'ionic://localhost',
	'http://localhost',
	'https://localhost',
	'http://localhost:5176',
	'http://mobile.streamient.orb.local',
	...String(process.env.STREAMIENT_MOBILE_WEB_ORIGINS || '').split(',').map((origin) => origin.trim().replace(/\/$/, '')).filter(Boolean),
]);
app.use((req, res, next) => {
	const mobileCorsPath = req.path.startsWith('/api/v1/mobile') || req.path === '/oauth/token' || req.path.startsWith('/.well-known/oauth-');
	const origin = String(req.headers.origin || '').replace(/\/$/, '');
	if (!mobileCorsPath || !origin || !mobileOrigins.has(origin)) return next();
	res.set('Access-Control-Allow-Origin', origin);
	res.set('Access-Control-Allow-Credentials', 'true');
	res.set('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
	res.set('Access-Control-Allow-Headers', 'Authorization,Content-Type,Digest,Upload-Checksum,Upload-Length,Upload-Offset,X-Upload-Checksum');
	res.set('Access-Control-Expose-Headers', 'Location,Upload-Chunk-Size,Upload-Length,Upload-Offset,Upload-State,WWW-Authenticate');
	res.vary('Origin');
	if (req.method === 'OPTIONS') return res.status(204).end();
	next();
});

// Stripe verifies the exact request bytes. Let Express match the endpoint before parsing JSON.
app.use(billingWebhook);
const excerptJson = express.json({ limit: '384kb' });
app.post(['/api/v1/notes/conversation-import', '/api/v1/notes/conversation-import/remove'], (req, res, next) => {
	if (!req.is('application/json')) return res.status(415).json({ error: 'Send confirmed excerpts as JSON.' });
	// Parser errors can contain the submitted text. Keep them out of error logs.
	excerptJson(req, res, err => err ? res.status(err.status || 400).json({ error: 'Invalid or oversized excerpt request.' }) : next());
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

app.use(cookieParser());

// --- Static file cache control ---
var _font_extensions = /\.(woff|woff2|ttf|otf|eot)$/i;
var _static_cache_control = process.env.NODE_ENV === 'production'
    ? {
        index: false,
        maxAge: '7d',
        etag: true,
        lastModified: true,
        setHeaders: (res, filePath) => {
            res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
            if (_font_extensions.test(filePath)) {
                res.setHeader('Access-Control-Allow-Origin', '*');
            }
        },
    }
    : {
        index: false,
        maxAge: '0',
        etag: false,
        lastModified: false,
        setHeaders: (res, filePath) => {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            if (_font_extensions.test(filePath)) {
                res.setHeader('Access-Control-Allow-Origin', '*');
            }
        },
    };

// --- Vanity docs domain (docs.streamient.com): serve the root-base build at / so
// URLs are clean (docs.streamient.com/guide/ instead of .../docs/guide/). Caddy
// preserves the Host header, so req.hostname reflects the public domain. ---
var _docs_dist_root = path.join(__dirname, 'docs-dist-root');
var _docs_vanity_hosts = (process.env.STREAMIENT_DOCS_VANITY_HOSTS || 'docs.streamient.com')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
if (fs.existsSync(_docs_dist_root)) {
    var _serve_docs_root = express.static(_docs_dist_root, { ..._static_cache_control, extensions: ['html'], index: 'index.html' });
    app.use((req, res, next) => {
        if (_docs_vanity_hosts.indexOf((req.hostname || '').toLowerCase()) === -1) return next();
        _serve_docs_root(req, res, () => res.status(404).sendFile(path.join(_docs_dist_root, '404.html')));
    });
}

// --- Docs site (VitePress built output) ---
var _docs_dist = path.join(__dirname, 'docs-dist');
if (fs.existsSync(_docs_dist)) {
    app.use('/docs', express.static(_docs_dist, { ..._static_cache_control, extensions: ['html'], index: 'index.html' }));
    app.use('/docs', (req, res) => {
        res.status(404).sendFile(path.join(_docs_dist, '404.html'));
    });
}

// Strip version segment from static paths: /static/v-abc123/js/app.js → /static/js/app.js
app.use('/static', (req, res, next) => {
    req.url = req.url.replace(/^\/v-[a-z0-9]+/i, '');
    next();
});
app.use('/static', express.static(path.join(__dirname, 'public'), _static_cache_control));
app.use('/white-label-assets', async (req, res, next) => { try { await assertTenantAvailable(req.path.split('/')[1]); next(); } catch { res.sendStatus(404); } }, express.static(getWhiteLabelAssetsDir(), _static_cache_control));
app.get('/auth-assets/:name', serveAuthAsset);

// No cache for dynamic content
app.use((req, res, next) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate, private');
    res.set('Cloudflare-CDN-Cache-Control', 'no-store');
    res.set('CDN-Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.removeHeader('ETag');
    next();
});

app.use(sessionMiddleware);
app.use(browserCsrfProtection);

app.use(resolveWhiteLabelRequest);

// Per-request hosted (SaaS) detection from the Host header — app.s.lan / *.streamient.com
// are hosted; bare k.lan is plain dev. Routes read req.isHosted instead of a global.
app.use((req, res, next) => {
	req.isHosted = Boolean(req.whiteLabelHostId) || resolveRequestHosted(req);
	next();
});

app.use(resolveTenant);

// Some account and OAuth endpoints use the session directly, before requireAuth.
app.use(['/oauth/authorize', '/reset-password', '/passkey/register', '/2fa/setup', '/2fa/confirm', '/profile/email-confirm',
	'/api/v1/account', '/api/v1/team', '/api/v1/profile', '/api/v1/oauth', '/api/v1/tokens', '/api/v1/2fa', '/api/v1/passkeys',
	'/api/v1/sessions', '/api/v1/settings', '/api/v1/export', '/api/v1/mobile', '/api/v1/obsidian', '/api/v1/git-repos', '/api/v1/projects/:id/git-repos'], (req, res, next) => {
	if (!req.session.signupExpiresAt) return next();
	if (req.baseUrl.toLowerCase() === '/oauth/authorize') return res.redirect('/dashboard');
	return res.status(403).json({ code: 'confirmation_required', error: 'Confirm your email address before using this feature.' });
});

app.use((req, res, next) => {
	if (hasStreamientDemoSessionEntry(req)) req.managaniSkip = true;
	next();
});

// HTTP request logging — after tenant resolution so host_id/user_id are available.
app.use(getPinoMiddleware());
app.use(managani.middleware);

// Auth routes mounted at root (/login, /signup, /logout, etc.)
app.use('/api/doc', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
	swaggerOptions: {
		persistAuthorization: true,
	},
}));

app.use('/', oauthRoutes);

// Screenshot serving — signed URLs, no auth middleware required
app.get('/api/v1/screenshots/:filename', (req, res) => {
	const { filename } = req.params;
	const { expires, sig } = req.query;

	if (!verifyScreenshotSignature(filename, expires, sig)) {
		return res.status(403).json({ error: 'Invalid or expired signature' });
	}

	const filePath = resolveScreenshotPath(filename);
	if (!filePath) return res.status(400).json({ error: 'Invalid filename' });

	res.sendFile(filePath, {
		headers: {
			'Content-Type': 'image/png',
			'Cache-Control': 'public, max-age=3600',
		},
	}, (err) => {
		if (err && !res.headersSent) res.status(404).json({ error: 'Screenshot not found' });
	});
});

app.use('/', authRoutes);
app.get('/api/v1/signup/session', signupSession);
app.use('/', billingRoutes);
app.use('/admin', adminRoutes);
// Usage limiters run after auth so each verified user or token owner gets its own bucket.
app.use('/api/v1', createApiAuthFailureLimiter(), requireAuth, ...createApiLimiters(), apiRoutes);

app.get('/', (req, res) => {
	if (req.session?.userId) {
		return res.redirect('/dashboard');
	}
	res.redirect('/login');
});

app.use('/', webRoutes);

// OpenTelemetry error handler — after all controllers, before other error middleware
OtelRuntime.setupExpressErrorHandler(app);

} // end SERVER_MODE === 'app'

async function start() {
	await connectDB();
	if (SERVER_MODE === 'app') await managani.initialize();
	await backfillGitSyncMode();
	await backfillTypesenseTrashFields();
	await backfillStarterPlan();
	if (SERVER_MODE === 'app' && config.isHosted) {
		await migrateFreeUserLimit();
		await migrateUnlimitedPlan();
	}
	await backfillTenantLimits();
	if (SERVER_MODE === 'app') await backfillProductUpdatesSeenAt();
	await initCache();
	if (SERVER_MODE === 'app') {
		try {
			await preloadAuthAssets();
			await preloadAuthBackgrounds();
			app.locals.getAuthLoginCoverUrl = () => getRandomAuthBackgroundUrl(app.locals.v) || getAuthAssetUrl('login-cover');
			app.locals.authLoginCoverUrl = app.locals.getAuthLoginCoverUrl();
		} catch (err) {
			log.warn({ err }, 'Auth asset preload failed');
			app.locals.getAuthLoginCoverUrl = () => '';
			app.locals.authLoginCoverUrl = '';
		}
	}
	await initTypesense();

	if (SERVER_MODE === 'scheduler') {
		const { startAccountDeletionWorker } = await import('./services/account_cleanup_service.js');
		await startAccountDeletionWorker();
		const { startScheduler } = await import('./modules/scheduler.js');
		startScheduler();
		log.info({ env: config.env }, 'Streamient scheduler running');
		return;
	}

	const server = app.listen(config.port, () => {
		log.info({ mode: SERVER_MODE, port: config.port, env: config.env }, `Streamient ${SERVER_MODE} running on port ${config.port}`);
	});

	await setupSocketIO(server, sessionMiddleware);
}

process.on('unhandledRejection', (reason, promise) => {
	OtelRuntime.recordException(reason instanceof Error ? reason : new Error(String(reason)));
	log.error({ err: reason instanceof Error ? reason : new Error(String(reason)) }, 'Unhandled rejection');
});
process.on('uncaughtException', (err) => {
	OtelRuntime.recordException(err);
	log.error({ err }, 'Uncaught exception');
});

start().catch((err) => {
	log.error({ err }, 'Failed to start');
	process.exit(1);
});

export default app;

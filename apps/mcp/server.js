import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import express from 'express';

import mcpConfig from './config.js';
import { ApiClient } from './lib/api-client.js';
import { authenticateHttpRequest, checkRequestScopes, isAppRestrictedToken, sessionBindingKeyForContext } from './lib/http-auth.js';
import { createBootstrap, sendRequestError } from './lib/bootstrap.js';
import { buildMcpServer, directToolOptions, needsDefaultProject } from './lib/registration.js';
import { createStdioLimiter } from './lib/tool-limits.js';
import { clientInfo } from './lib/client-info.js';
import { MCP_TOOL_PROFILES } from './tools/profile.js';
import { buildProtectedResourceMetadata, getRequestExternalBaseUrl } from '../../modules/oauth.js';

const stdio = !process.argv[2] || process.argv[2] === '--stdio';
if (stdio) process.env.LOG_STDERR = 'true';
const { createLogger } = await import('../../modules/logger.js');
const McpRateLimit = stdio ? { runToolWithLimits: createStdioLimiter() } : (await import('../../modules/mcp_rate_limit.js')).default;

const PORT = mcpConfig.port;
const API_BASE_URL = mcpConfig.apiBaseUrl;
const MCP_PRODUCT = 'streamient';
const log = createLogger('mcp');
const resolveBootstrap = createBootstrap();
// This process has one upstream API. Only remember the protocol, never a grant.
let knownRetrievalVersion;

function estimateTokens(value) {
  return Math.ceil(String(value || '').length / 4);
}

function summarizeToolResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((item) => item?.type === 'text')
    .map((item) => item.text || '')
    .join('\n');
  const structuredText = result?.structuredContent?.data === undefined ? '' : JSON.stringify(result.structuredContent.data);
  return {
    content_items: content.length,
    text_chars: text.length,
    structured_chars: structuredText.length,
    estimated_tokens: estimateTokens(structuredText || text),
  };
}

function logToolTelemetry(event) {
  const level = event?.success === false ? 'warn' : 'info';
  log[level]({ event: 'mcp_tool_call', ...event }, `mcp tool ${event?.tool || ''} ${event?.success === false ? 'failed' : 'ok'}`.trim());
}

// An OAuth token minted for the restricted /mcp/app audience stays app-scoped
// on every endpoint; the path alone can never widen it to the full profile.
function resolveToolProfile(authContext, pathProfile = MCP_TOOL_PROFILES.FULL) {
  return isAppRestrictedToken(authContext) ? MCP_TOOL_PROFILES.APP : pathProfile;
}

function sendAuthResponse(res, response) {
  if (response?.headers) {
    for (const [key, value] of Object.entries(response.headers)) {
      res.setHeader(key, value);
    }
  }
  return res.status(response?.status || 401).json(response?.body || { error: 'Authentication required' });
}

function logMcpRequest(event) {
  const level = event?.success === false ? 'error' : 'info';
  log[level]({ event: 'mcp_request', ...event }, `mcp ${event?.transport || 'http'} ${event?.method || ''}`.trim());
}

async function createServer(apiAuth, { projectId, claims, userAgent, transport, cacheKey, needsProject, direct, toolProfile = MCP_TOOL_PROFILES.FULL, rateLimitKey, clientIp, requestSignal } = {}) {
  const api = new ApiClient(API_BASE_URL, apiAuth, clientIp, requestSignal);
  const bootstrapStart = performance.now();
  const bootstrap = direct || await resolveBootstrap(api, { projectId, cacheKey, needsProject });
  if (!direct) knownRetrievalVersion = bootstrap.retrievalVersion;
  api.requireV5Reads = bootstrap.retrievalVersion >= 5;
  api.directSearch = bootstrap.retrievalVersion >= 4;
  const bootstrapMs = performance.now() - bootstrapStart;
  const registrationStart = performance.now();

  function wrapHandler(name, run, server) {
    return async (params, extra) => {
      const started = performance.now();
      const identity = clientInfo({ claims, version: server.server.getClientVersion(), userAgent });
      api.setMcpClient(identity.client);
      const args = JSON.stringify(params || {});
      const metrics = {
        tool: name,
        transport,
        tool_profile: toolProfile,
        ...identity,
        args_chars: args.length,
        args_estimated_tokens: estimateTokens(args),
        requested_per_page: params?.per_page ?? params?.limit ?? null,
      };
      try {
        const result = await McpRateLimit.runToolWithLimits({ product: MCP_PRODUCT, rateLimitKey, toolName: name, run: () => run(params, extra) });
        logToolTelemetry({
          ...metrics,
          duration_ms: performance.now() - started,
          success: !result?.isError,
          result: summarizeToolResult(result),
          error: result?.isError ? 'tool_error_envelope' : undefined,
        });
        return result;
      } catch (err) {
        logToolTelemetry({ ...metrics, duration_ms: performance.now() - started, success: false, error: 'tool_failed', status: err.status });
        throw err;
      }
    };
  }

  const server = buildMcpServer(api, { ...bootstrap, toolProfile, wrapHandler });
  return { server, api, bootstrap, bootstrapMs, bootstrapCacheHit: bootstrap.cacheHit, registrationMs: performance.now() - registrationStart };
}

if (stdio) {
  // stdio transport (default for Claude Desktop etc.)
  const token = process.env['ACCESS-TOKEN'];
  if (!token) {
    log.error('ACCESS-TOKEN environment variable required for stdio transport');
    process.exit(1);
  }

  const projectId = process.env['PROJECT-ID'] || null;
  try {
    const { server } = await createServer(token, { projectId, transport: 'stdio' });
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (err) {
    log.error({ status: err.status }, 'Fatal error starting Streamient MCP stdio server');
    process.exit(1);
  }
} else {
  // Only hosted transports use MongoDB, Memcached, and HTTP tracing.
  const { setupExpressErrorHandler: setupOtelExpressErrorHandler } = await import('./tracing.js');
  const { connectDB } = await import('../../db.js');
  await connectDB();
  const app = express();

  // Health check — no auth, no rate limit
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', transport: 'http' });
  });

  app.get('/.well-known/oauth-protected-resource', (req, res) => {
	res.json(buildProtectedResourceMetadata(getRequestExternalBaseUrl(req)));
  });

  app.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
	const baseUrl = getRequestExternalBaseUrl(req);
	res.json(buildProtectedResourceMetadata(`${baseUrl}/mcp`));
  });

  app.get('/.well-known/oauth-protected-resource/mcp/app', (req, res) => {
	const baseUrl = getRequestExternalBaseUrl(req);
	res.json(buildProtectedResourceMetadata(`${baseUrl}/mcp/app`));
  });

  app.get('/.well-known/oauth-protected-resource/sse', (req, res) => {
	const baseUrl = getRequestExternalBaseUrl(req);
	res.json(buildProtectedResourceMetadata(`${baseUrl}/sse`));
  });

  app.use(McpRateLimit.createIpFloodLimiter(MCP_PRODUCT));
  app.use(McpRateLimit.createUnauthLimiter(MCP_PRODUCT));
  app.use(McpRateLimit.createSseOpenLimiter(MCP_PRODUCT));
  const authenticatedRequestLimiter = McpRateLimit.createAuthenticatedRequestLimiter(MCP_PRODUCT);
  app.use(express.json({ limit: '2mb' }));
  app.use((err, _req, res, next) => {
    if (err.type !== 'entity.too.large') return next(err);
    res.status(413).json({ code: 'payload_too_large', error: 'MCP JSON requests are limited to 2 MiB. Reduce the request size or edit the original file.' });
  });

  // SSE endpoint
  const sseTransports = new Map();

  app.get('/sse', async (req, res) => {
    try {
      const authContext = authenticateHttpRequest(req);
      if (!authContext.ok) return sendAuthResponse(res, authContext.response);

      const projectId = req.headers['x-project-id'] || null;
      const scopeResponse = checkRequestScopes(authContext, null);
      if (scopeResponse) return sendAuthResponse(res, scopeResponse);
      const authKey = sessionBindingKeyForContext(authContext);
      const rateLimitKey = McpRateLimit.getAuthContextRateLimitKey(MCP_PRODUCT, req, authContext);
      const { server, api, bootstrap } = await createServer(authContext.apiAuth, { clientIp: McpRateLimit.getClientIp(req), projectId, transport: 'sse', claims: authContext.tokenClaims, cacheKey: authKey, rateLimitKey, toolProfile: resolveToolProfile(authContext) });
      const transport = new SSEServerTransport('/messages', res);
      sseTransports.set(transport.sessionId, {
		server,
		api,
		bootstrap,
		transport,
		authKey,
		mode: authContext.mode,
		rateLimitKey,
	});

      res.on('close', () => {
        sseTransports.delete(transport.sessionId);
      });

      await server.connect(transport);
    } catch (err) {
      log.error({ status: err.status }, 'Error starting Streamient MCP SSE connection');
      if (!res.headersSent) {
        sendRequestError(res, err);
      }
    }
  });

  app.post('/messages', async (req, res) => {
    try {
      const authContext = authenticateHttpRequest(req);
      if (!authContext.ok) return sendAuthResponse(res, authContext.response);
      if (!await McpRateLimit.consumeAuthenticatedRequest(MCP_PRODUCT, authenticatedRequestLimiter, req, res, authContext)) return;
      const sessionId = req.query.sessionId;
      const session = sseTransports.get(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (session.authKey !== sessionBindingKeyForContext(authContext)) {
		return sendAuthResponse(res, authContext.response || { status: 401, body: { error: 'Session authentication mismatch' } });
	}
	if (session.api.clientIp !== McpRateLimit.getClientIp(req)) return res.status(401).json({ error: 'Session client address mismatch' });
	const scopeResponse = checkRequestScopes(authContext, req.body);
	if (scopeResponse) return sendAuthResponse(res, scopeResponse);
      // The bridge token minted at connection time expires long before the
      // outer OAuth token. Refresh it from this request's freshly validated
      // identity so long-lived SSE sessions never reuse a stale credential.
      if (authContext.mode === 'oauth') session.api.setAuth(authContext.apiAuth);
      // Recheck membership and token revocation even for tools/list and ping.
      const current = await resolveBootstrap(session.api, { needsProject: false });
      if (['retrievalVersion', 'emailFeatureEnabled', 'gitSyncFeatureEnabled', 'projectActivityFeatureEnabled'].some(key => current[key] !== session.bootstrap[key])) {
        return res.status(409).json({ error: 'Streamient capabilities changed. Reconnect before continuing.' });
      }
      // express.json() has already consumed the request stream, so the parsed
      // body must be handed to the transport explicitly; otherwise it falls back
      // to getRawBody and fails with "stream is not readable".
      await session.transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      log.error({ status: err.status }, 'Error handling Streamient MCP SSE message');
      if (!res.headersSent) {
        sendRequestError(res, err);
      }
    }
  });

  // Streamable HTTP endpoint — stateless (no sessions)
  // Shared handler for all methods on /mcp and /mcp/app
  const handleMcp = (toolProfile = MCP_TOOL_PROFILES.FULL) => async (req, res) => {
    const requestStart = performance.now();
    // Stateless HTTP has no shared transport to receive a later cancellation notification.
    const disconnect = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) disconnect.abort();
    });
    const method = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping'].includes(req.body?.method) ? req.body.method : req.method;
    const metrics = { method, transport: 'streamable-http', tool_profile: toolProfile };
    res.once('finish', () => logMcpRequest({ ...metrics, duration_ms: performance.now() - requestStart, status: res.statusCode, success: res.statusCode < 400 }));
    try {
      const authContext = authenticateHttpRequest(req);
      if (!authContext.ok) return sendAuthResponse(res, authContext.response);
      const rateLimitKey = McpRateLimit.getAuthContextRateLimitKey(MCP_PRODUCT, req, authContext);
      if (!await McpRateLimit.consumeAuthenticatedRequest(MCP_PRODUCT, authenticatedRequestLimiter, req, res, authContext)) return;
	const scopeResponse = checkRequestScopes(authContext, req.body);
	if (scopeResponse) return sendAuthResponse(res, scopeResponse);

      const projectId = req.headers['x-project-id'] || null;
      const effectiveProfile = resolveToolProfile(authContext, toolProfile);
      const cacheKey = sessionBindingKeyForContext(authContext);
      const claims = authContext.tokenClaims;
      const userAgent = req.headers['user-agent'];
      metrics.tool_profile = effectiveProfile;
      const direct = req.method === 'POST' && directToolOptions(req.body, effectiveProfile, knownRetrievalVersion);
      const { server, api, bootstrapMs, bootstrapCacheHit, registrationMs } = await createServer(authContext.apiAuth, {
        clientIp: McpRateLimit.getClientIp(req), projectId, claims, userAgent, cacheKey, toolProfile: effectiveProfile, rateLimitKey,
        direct, needsProject: needsDefaultProject(req.body), transport: metrics.transport, requestSignal: disconnect.signal,
      });
      const version = method === 'initialize' ? req.body.params?.clientInfo : null;
      Object.assign(metrics, clientInfo({ claims, userAgent, version }), { bootstrap_ms: bootstrapMs, bootstrap_cache_hit: bootstrapCacheHit, registration_ms: registrationMs });
      if (direct) {
        // Defer committing HTTP headers until the authenticated endpoint replies.
        // Local rejections (including SDK validation and limits) still need auth.
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        const webRequest = new Request(new URL(req.path, 'http://localhost'), { method: 'POST', headers: req.headers });
        const response = await transport.handleRequest(webRequest, { parsedBody: req.body });
        if ((direct.directSearch && api.lastStatus === 404) || api.retrievalChanged) knownRetrievalVersion = undefined;
        if (disconnect.signal.aborted) return;
        if (!api.lastStatus) await api.get('/features');
        if ([401, 403].includes(api.lastStatus)) return sendRequestError(res, { status: api.lastStatus });
        return res.status(response.status).set(Object.fromEntries(response.headers)).send(Buffer.from(await response.arrayBuffer()));
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (disconnect.signal.aborted) return;
      if (!res.headersSent) sendRequestError(res, err);
      else log.error({ status: err.status }, 'Error handling Streamient MCP response');
    }
  };

  const handleFullMcp = handleMcp(MCP_TOOL_PROFILES.FULL);
  const handleAppMcp = handleMcp(MCP_TOOL_PROFILES.APP);

  app.post('/mcp', handleFullMcp);
  app.get('/mcp', handleFullMcp);
  app.delete('/mcp', handleFullMcp);
  app.post('/mcp/app', handleAppMcp);
  app.get('/mcp/app', handleAppMcp);
  app.delete('/mcp/app', handleAppMcp);

  // Root alias — MCP clients are usually configured with the bare domain
  app.post('/', handleFullMcp);
  app.get('/', handleFullMcp);
  app.delete('/', handleFullMcp);

  setupOtelExpressErrorHandler(app);

  app.listen(PORT, () => {
    log.info({ port: PORT, sse: `/sse`, http: `/mcp`, app: `/mcp/app` }, `Streamient MCP server running on port ${PORT}`);
  });
}

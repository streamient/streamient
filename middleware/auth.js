import { holdTenantRequest } from '../modules/tenancy.js';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import config from '../config.js';
import csrfProtection from './csrf.js';
import { publicSessionId } from '../services/user_session_service.js';
import { User } from '../model/user.js';
import { buildBearerChallenge, getApiProtectedResourceMetadataUrl, hasRequiredScopes, verifyApiAccessToken, verifyMcpBridgeToken } from '../modules/oauth.js';
import { applyTenantContextToSession, ensureOwnerMembershipForUser, initializeSessionTenant, resolveActiveTenantContext } from '../modules/tenancy.js';
import * as OtelRuntime from '../modules/otel_runtime.js';

export const SOCKET_TOKEN_EXPIRES_IN_SECONDS = 900;
export const SOCKET_TOKEN_REFRESH_AFTER_SECONDS = 600;

async function applyTenantContext(req, userId, preferredTenantId = null, preferredHostId = null, updateSession = false) {
	const context = updateSession
		? await initializeSessionTenant(req.session, userId, preferredTenantId, preferredHostId)
		: await resolveActiveTenantContext(userId, preferredTenantId, preferredHostId);

	if (!context?.activeTenant) return false;
	if (!updateSession && ((preferredTenantId && String(preferredTenantId) !== context.activeTenant.tenantId) || (preferredHostId && String(preferredHostId) !== context.activeTenant.host_id))) return false;

	req.tenantId = context.activeTenant.tenantId;
	req.host_id = context.activeTenant.host_id;
	req.memberRole = context.activeTenant.role;
	req.accessibleTenants = context.accessibleTenants;
	OtelRuntime.setTraceAttributes({ 'enduser.id': userId, 'enduser.host_id': context.activeTenant.host_id, 'enduser.role': context.activeTenant.role });
	return true;
}

// Only explicitly supported knowledge reads are available to scoped personal tokens.
export function allowsKnowledgeRead(req) {
	if (req.baseUrl !== '/api/v1') return false;
	if (req.method === 'GET') return /^\/(?:features|counts|graph|search\/tags|memories\/tags\/suggest|(?:projects|notes|memories|urls|emails)(?:\/[a-f0-9]{24})?|emails\/[a-f0-9]{24}\/thread|urls\/[a-f0-9]{24}\/pages(?:\/[a-f0-9]{24})?)\/?$/i.test(req.path);
	return req.method === 'POST' && /^\/(?:(?:notes|memories|urls|emails)\/search|search\/(?:all|knowledge|quick|mcp)|resolve)\/?$/i.test(req.path);
}

export async function requireAuth(req, res, next) {
	// Already authenticated earlier in this request (app-level API mount); skip the repeat lookup.
	if (req.authMethod) return next();
	if (req.session?.userId && !/^(Bearer|Token) /.test(req.headers.authorization || '')) {
		if (req.csrfDeferred) {
			let verified = false;
			csrfProtection(req, res, () => { verified = true; });
			if (!verified) return;
		}
		req.userId = req.session.userId;
		req.authMethod = 'session';
		if (req.session.signupDeliveryFailed) res.locals.signupDeliveryFailed = true;
		const preferredTenantId = req.whiteLabelHostId ? null : req.session.tenantId;
		const preferredHostId = req.whiteLabelHostId || req.session.host_id;
		const ok = await applyTenantContext(req, req.userId, preferredTenantId, preferredHostId, true);
		if (!ok) {
			if (req.session.signupExpiresAt) {
				if (req.originalUrl.startsWith('/api/')) return res.status(401).json({ error: 'Sign in with a magic link to confirm your email address.' });
				return res.redirect('/login?confirmation=required');
			}
			if (!req.originalUrl.startsWith('/api/') && req.accepts('html')) {
				return res.status(403).render('auth/login', { error: 'Your account does not have access to any active teams yet.' });
			}
			return res.status(403).json({ error: 'No active account access found' });
		}
		if (req.whiteLabelHostId && req.host_id !== req.whiteLabelHostId) {
			delete req.session.userId;
			delete req.session.lastLoginRecordedAt;
			applyTenantContextToSession(req.session, null);
			if (!req.originalUrl.startsWith('/api/') && req.accepts('html')) {
				return res.status(403).render('auth/login', { error: 'Your account does not have access to this branded account.' });
			}
			return res.status(403).json({ error: 'No access to this branded account' });
		}
		if (!req.session.lastLoginRecordedAt) {
			const timestamp = new Date();
			req.session.lastLoginRecordedAt = timestamp.toISOString();
			await User.findByIdAndUpdate(req.userId, { $set: { last_login: timestamp } });
		}
		return acceptAuthenticatedRequest(req, res, next);
	}

	const authHeader = req.headers.authorization;
	if (authHeader?.startsWith('Bearer ')) {
		const token = authHeader.slice(7);
		try {
			let payload;
			try {
				payload = verifyMcpBridgeToken(token);
				req.authMethod = 'mcp-bridge';
				req.mcpClientId = payload.client_id;
				req.mcpAppRestricted = payload.mcp_app_restricted === true;
				req.oauthScopes = payload.scope || '';
			} catch {
				try {
					payload = verifyApiAccessToken(token);
					req.authMethod = 'oauth-api';
					req.oauthClientId = payload.client_id;
					req.oauthScopes = payload.scope || '';
				} catch {
					payload = jwt.verify(token, config.jwtSecret);
					// 'kumbukum-api' accepted during the rebrand transition so pre-rename tokens keep working
					if (payload.aud && payload.aud !== 'streamient-api' && payload.aud !== 'kumbukum-api') {
						return res.status(401).json({ error: 'This bearer token is not valid for the Streamient API' });
					}
					req.authMethod = 'bearer';
				}
			}

			req.userId = payload.userId || payload.sub;
			const preferredTenantId = req.whiteLabelHostId ? null : payload.tenantId;
			const preferredHostId = req.whiteLabelHostId || payload.host_id;
			const ok = await applyTenantContext(req, req.userId, preferredTenantId, preferredHostId, false);
			if (!ok) return res.status(401).json({ error: 'Token is not valid for any active account' });
			if ((payload.host_id && payload.host_id !== req.host_id) || (payload.tenantId && String(payload.tenantId) !== req.tenantId)) return res.status(401).json({ error: 'Token is not valid for this account' });
			if (req.whiteLabelHostId && req.host_id !== req.whiteLabelHostId) return res.status(403).json({ error: 'Token is not valid for this branded account' });
			return acceptAuthenticatedRequest(req, res, next);
		} catch {
			return res.status(401).json({ error: 'Invalid token' });
		}
	}

	if (authHeader?.startsWith('Token ')) {
		const accessToken = authHeader.slice(6);
		const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
		let user = await User.findOneAndUpdate({ 'access_tokens.token_hash': tokenHash, is_active: true }, { $set: { is_active: true } }, { returnDocument: 'after', timestamps: false }).select('host_id tenant access_tokens').lean();
		if (!user) user = await User.findOneAndUpdate({ 'access_tokens.token': accessToken, is_active: true }, { $set: { is_active: true } }, { returnDocument: 'after', timestamps: false }).select('host_id tenant access_tokens').lean();
		if (user) {
			await ensureOwnerMembershipForUser(user);
			req.userId = user._id.toString();
			req.authMethod = 'token';
			const matched = user.access_tokens.find((t) => t.token_hash === tokenHash || t.token === accessToken);
			if (!matched) return res.status(401).json({ error: 'Unknown token' });
			if (matched.scope && (matched.scope !== 'knowledge:read' || !matched.host_id || !allowsKnowledgeRead(req))) return res.status(403).json({ error: 'This token only allows reading workspace knowledge.', code: 'insufficient_scope' });
			req.tokenLabel = matched.name;
			req.tokenScope = matched.scope;
			const preferredTenantId = req.whiteLabelHostId || matched.host_id ? null : user.tenant?.toString();
			const preferredHostId = matched.host_id || req.whiteLabelHostId || user.host_id;
			const ok = await applyTenantContext(req, req.userId, preferredTenantId, preferredHostId, false);
			if (!ok) return res.status(401).json({ error: 'Token is not valid for any active account' });
			if (req.whiteLabelHostId && req.host_id !== req.whiteLabelHostId) return res.status(403).json({ error: 'Token is not valid for this branded account' });
			return acceptAuthenticatedRequest(req, res, next);
		}
	}

	if (!authHeader && !req.originalUrl.startsWith('/api/') && req.accepts('html')) {
		return res.redirect('/login');
	}
	return res.status(401).json({ error: 'Authentication required' });
}

export function requireOAuthScopes(...requiredScopes) {
	return function oauthScopeMiddleware(req, res, next) {
		if (!['oauth-api', 'mcp-bridge'].includes(req.authMethod)) return next();
		if (hasRequiredScopes(req.oauthScopes, requiredScopes)) return next();
		res.set('WWW-Authenticate', buildBearerChallenge({
			resourceMetadataUrl: getApiProtectedResourceMetadataUrl(),
			scopes: requiredScopes,
			error: 'insufficient_scope',
			errorDescription: 'The access token does not include the required scope.',
		}));
		return res.status(403).json({ error: 'Insufficient OAuth scope', code: 'insufficient_scope', required_scopes: requiredScopes });
	};
}

export function generateToken(userId, host_id, tenantId = null) {
	return jwt.sign({ userId, host_id, tenantId }, config.jwtSecret, { expiresIn: '7d' });
}

export function generateSocketToken(userId, host_id, tenantId = null, sessionId = null, signupExpiresAt) {
	return jwt.sign({ userId, host_id, tenantId, signupExpiresAt, ...(sessionId ? { sid: publicSessionId(sessionId) } : {}) }, config.jwtSecret, { expiresIn: SOCKET_TOKEN_EXPIRES_IN_SECONDS, audience: 'streamient-socket' });
}


async function acceptAuthenticatedRequest(req, res, next) {
	if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
		try { await holdTenantRequest(req.host_id, req, res); } catch (error) { return res.status(error.status || 503).json({ error: error.message, code: error.code }); }
	}
	return next();
}

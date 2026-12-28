import { createManaganiModule } from './managani_module.js';
import { createLogger } from './logger.js';
import { encrypt, decrypt } from './encryption.js';
import { User } from '../model/user.js';
import { getSetting, setSetting } from '../services/system_settings_service.js';
import { effectiveHostedPlan, hasProductAccess, isPaidPlan } from '../services/subscription_access_service.js';

const log = createLogger('managani');
const appInstance = process.env.APP_INSTANCE || 'streamient';
const appVersion = process.env.APP_VERSION || process.env.OTEL_SERVICE_VERSION || '0';
const appLocation = process.env.APP_LOCATION || process.env.STREAMIENT_APP_LOCATION || 'us';
const ignoredPaths = ['/admin', '/login', '/signup', '/logout', '/forgot-password', '/reset-password', '/verify-email', '/oauth', '/static', '/white-label-assets', '/auth-assets', '/health', '/docs', '/api/doc', '/socket.io', '/favicon.ico', '/robots.txt', '/import', '/billing/webhook'];

function idString(value) {
	if (!value) return '';
	return typeof value.toString === 'function' ? value.toString() : String(value);
}

function resolveBackendBaseUrl(baseUrl) {
	const url = new URL(baseUrl);
	if (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1', 'm.lan'].includes(url.hostname)) return 'http://managani-app-1:3000';
	return baseUrl;
}

function mapStreamientUser(user, context = {}) {
	if (!user) return null;
	const req = context.req;
	const res = context.res;
	const id = idString(user.id || user._id || user.user_id || req?.userId || req?.session?.userId);
	if (!id) return null;
	const memberRole = req?.memberRole || req?.session?.memberRole || user.member_role || user.role || 'member';
	const hostId = idString(req?.host_id || req?.session?.host_id || user.host_id);
	const tenantId = idString(req?.tenantId || req?.session?.tenantId || user.tenant_id);
	const billingUser = context.billingUser || res?.locals?.billing_user || req?.billingUser;
	const isHosted = req?.isHosted ?? res?.locals?.is_hosted;
	const plan = res?.locals?.plan;
	const status = billingUser?.subscription_status;
	const lifetime = res?.locals?.lifetime_state === 'active';
	const isTrial = !lifetime && status === 'trialing' && hasProductAccess(billingUser);
	const billing = isHosted && status && plan && hostId ? {
		plan: effectiveHostedPlan(billingUser, plan),
		is_paid: isPaidPlan(plan) && (lifetime || ['active', 'past_due'].includes(status)),
		is_trial: isTrial,
		billing_account_id: hostId,
		billing_verified_at: new Date().toISOString(),
	} : null;
	return {
		id,
		email: user.email || '',
		name: user.name || user.full_name || '',
		avatar: user.avatar || user.avatar_url || '',
		role: ['owner', 'admin'].includes(memberRole) ? 'admin' : 'user',
		host_id: hostId,
		workspace_id: hostId,
		...(billing && { is_paid: billing.is_paid }),
		location: appLocation,
		metadata: {
			host_id: hostId,
			tenant_id: tenantId,
			account_role: memberRole,
			...(billing && { billing_context: billing, account_plan: billing.plan, is_paid: billing.is_paid, is_trial: billing.is_trial, billing_account_id: hostId, billing_verified_at: billing.billing_verified_at }),
		},
	};
}

async function resolveStreamientUser(req, res) {
	const userId = req.userId || req.session?.userId;
	if (!userId) return null;
	const viewUser = res.locals?.user;
	if (viewUser && idString(viewUser._id || viewUser.id) === idString(userId)) return viewUser;
	return User.findById(userId).select('email name host_id');
}

function resolveStreamientMetadata(req, res) {
	return {
		...(res?.locals?.managani_page && { ...res.locals.managani_page, surface: 'in_app', workspace_id: req.host_id }),
		request_host: req.hostname || '',
		member_role: req.memberRole || req.session?.memberRole || '',
		is_hosted: req.isHosted === true,
	};
}

function shouldTrackStreamientRequest(req, res) {
	if (req.method !== 'GET') return true;
	if (res?.locals?.managani_page) return res.statusCode === 200;
	// Browser data fetches and redirects do not represent a page the user viewed.
	return !req.headers?.['sec-fetch-dest'] && (!res || res.statusCode < 300);
}

const managani = createManaganiModule({
	settingsStore: { getSetting, setSetting },
	secretCodec: { encrypt, decrypt },
	resolveUser: resolveStreamientUser,
	mapUser: mapStreamientUser,
	resolveMetadata: resolveStreamientMetadata,
	resolveBackendBaseUrl,
	logger: log,
	appInstance,
	appVersion,
	appLocation,
	ignorePaths: [...ignoredPaths, '/ajax'],
	shouldTrack: shouldTrackStreamientRequest,
});

export const _private = {
	shouldTrackStreamientRequest,
	mapStreamientUser,
	resolveStreamientMetadata,
	resolveBackendBaseUrl,
};

export default managani;

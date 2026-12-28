import { MagicLink } from '../model/magic_link.js';
import { sendMagicLinkEmail, wasEmailAccepted } from './email_service.js';
import { User } from '../model/user.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('magic-link');

export async function sendMagicLink(email, baseUrl = null, options = {}) {
	let userId = options.userId || null;
	if (!userId) {
		const user = await User.findOne({ email, $or: [{ is_active: true }, { verification_deactivated: true, is_verified: false, verification_expires_at: { $lte: new Date() } }] }).select('_id');
		if (!user) return false; // silent fail to prevent enumeration
		userId = user._id;
	}

	const generateLink = options.generateLink || ((id) => MagicLink.generate(id, { email: email.trim().toLowerCase() }));
	const sendEmail = options.sendEmail || sendMagicLinkEmail;
	const link = await generateLink(userId);
	try {
		return wasEmailAccepted(await sendEmail(email, link.token, baseUrl));
	} catch (err) {
		log.warn({ err }, 'Magic-link email delivery failed');
		return false;
	}
}

export async function isMagicLinkValid(token) {
	if (typeof token !== 'string' || !token) return false;
	const link = await MagicLink.findOne({
		token,
		$or: [{ purpose: 'login' }, { purpose: { $exists: false } }],
		used: false,
		expires_at: { $gt: new Date() },
	}).select('_id');
	return Boolean(link);
}

export async function verifyMagicLink(token) {
	const link = await MagicLink.verify(token);
	if (!link) return null;

	const user = await User.findById(link.user, '+signup_checkout');
	if (!user || (link.email && link.email !== user.email)) return null;
	const expiredSignup = user.verification_deactivated && !user.is_verified && user.verification_expires_at && user.verification_expires_at <= new Date();
	if (!user.is_active && !expiredSignup) return null;

	return user;
}

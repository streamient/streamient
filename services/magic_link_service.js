import { MagicLink } from '../model/magic_link.js';
import { sendMagicLinkEmail, wasEmailAccepted } from './email_service.js';
import { User } from '../model/user.js';
import { createLogger } from '../modules/logger.js';

const log = createLogger('magic-link');

export async function sendMagicLink(email, baseUrl = null, options = {}) {
	let userId = options.userId || null;
	if (!userId) {
		const user = await User.findOne({ email, is_active: true }).select('_id');
		if (!user) return false; // silent fail to prevent enumeration
		userId = user._id;
	}

	const generateLink = options.generateLink || ((id) => MagicLink.generate(id));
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

	const user = await User.findById(link.user);
	if (!user || !user.is_active) return null;

	return user;
}

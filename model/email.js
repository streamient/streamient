import mongoose from './mongoose.js';
import { textSanitizerPlugin } from '../modules/text_sanitize.js';

const emailSchema = new mongoose.Schema(
	{
		message_id: { type: String, trim: true, default: '' },
		references: [{ type: String, trim: true }],
		in_reply_to: { type: String, trim: true, default: '' },

		from: [{ type: String, trim: true }],
		to: [{ type: String, trim: true }],
		cc: [{ type: String, trim: true }],
		bcc: [{ type: String, trim: true }],
		subject: { type: String, trim: true, default: '' },

		text_content: { type: String, default: '' },
		html_content: { type: String, default: '' },
		html_content_has_remote_images: { type: Boolean, default: false },
		attachment_text_content: { type: String, default: '' },

		source: { type: String, enum: ['api', 'emailforwarding'], default: 'api' },
		raw_hash: { type: String, default: '' },
		raw_hash_guard: { type: Boolean, select: false },
		mailbox: { type: String, enum: ['inbox', 'archived', 'sent', 'spam'], default: 'inbox' },
		labels: [{ type: String, trim: true }],

		project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
		owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
		host_id: { type: String, required: true, index: true },
		is_indexed: { type: Boolean, default: false },
		index_claim: { type: String, default: null },
		index_cleanup_claims: { type: [String], default: undefined, select: false },
		in_trash: { type: Boolean, default: false },
		trashed_at: { type: Date, default: null },
	},
	{ timestamps: true },
);

emailSchema.index({ host_id: 1, in_trash: 1, project: 1 });
emailSchema.index({ host_id: 1, updatedAt: 1, _id: 1 });
emailSchema.index({ host_id: 1, in_trash: 1, updatedAt: -1, _id: -1 });
emailSchema.index({ host_id: 1, in_trash: 1, project: 1, updatedAt: -1, _id: -1 });
emailSchema.index({ host_id: 1, in_trash: 1, createdAt: -1, updatedAt: -1, _id: -1 });
emailSchema.index({ host_id: 1, in_trash: 1, project: 1, createdAt: -1, updatedAt: -1, _id: -1 });
emailSchema.index({ host_id: 1, in_trash: 1, mailbox: 1, updatedAt: -1 });
emailSchema.index({ host_id: 1, in_trash: 1, labels: 1 });
emailSchema.index({ is_indexed: 1, in_trash: 1 });
emailSchema.index({ host_id: 1, is_indexed: 1, updatedAt: -1 });
emailSchema.index({ host_id: 1, message_id: 1 }, { unique: true, name: 'host_message_id_unique', partialFilterExpression: { message_id: { $type: 'string', $gt: '' } } });
// Only new hash-only deliveries opt in. Existing duplicate hashes must not block index creation.
emailSchema.index({ host_id: 1, raw_hash: 1 }, { unique: true, name: 'host_raw_hash_unique', partialFilterExpression: { raw_hash_guard: true } });
emailSchema.index({ host_id: 1, references: 1 });
emailSchema.index({ host_id: 1, in_reply_to: 1 });

emailSchema.plugin(textSanitizerPlugin);

export const Email = mongoose.model('Email', emailSchema);

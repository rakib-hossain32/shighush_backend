import { Schema, model, Document } from 'mongoose';

/**
 * Append-only log of every notification attempt. This is the honest record
 * behind the mail service: `not_configured` means no provider was set up and
 * nothing was sent — never reported as success. No public endpoint reads it.
 */
export interface INotificationLog extends Document {
	type: string;
	recipient: string;
	subject: string;
	status: 'sent' | 'failed' | 'not_configured' | 'skipped_no_recipient';
	provider?: 'resend' | 'smtp';
	providerMessageId?: string;
	error?: string;
	caseId?: string;
	createdAt: Date;
}

const schema = new Schema<INotificationLog>(
	{
		type: { type: String, required: true, maxlength: 60 },
		recipient: { type: String, default: '', maxlength: 254 },
		subject: { type: String, required: true, maxlength: 300 },
		status: {
			type: String,
			enum: ['sent', 'failed', 'not_configured', 'skipped_no_recipient'],
			required: true,
		},
		provider: { type: String, enum: ['resend', 'smtp'] },
		providerMessageId: { type: String, maxlength: 200 },
		error: { type: String, maxlength: 500 },
		caseId: { type: String, maxlength: 40 },
	},
	{ timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ createdAt: -1 });
schema.index({ type: 1, status: 1, createdAt: -1 });

const NotificationLog = model<INotificationLog>('NotificationLog', schema);
export default NotificationLog;

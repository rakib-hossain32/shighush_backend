import { Resend } from 'resend';
import nodemailer, { type Transporter } from 'nodemailer';
import config from '@/config/environment';
import NotificationLog from '@/models/notificationLog.model';
import logger from '@/utils/logger';

/**
 * Modular mail service.
 *
 * Provider selection (env only, placeholders in .env.example):
 *  1. RESEND_API_KEY set            -> Resend
 *  2. SMTP_HOST (+SMTP_USER/PASS)   -> SMTP via nodemailer
 *  3. neither                       -> NOT configured: nothing is sent, the
 *     attempt is logged as `not_configured`, and callers get that honest
 *     state. There is no fake success anywhere in this module.
 *
 * Every attempt is recorded in NotificationLog. Sending never throws into
 * the calling request flow; the result object carries the real outcome.
 */

export type MailStatus =
	| 'sent'
	| 'failed'
	| 'not_configured'
	| 'skipped_no_recipient';

export interface MailResult {
	status: MailStatus;
	provider?: 'resend' | 'smtp';
}

export function mailProvider(): 'resend' | 'smtp' | null {
	if (config.mail.resendApiKey) return 'resend';
	if (config.mail.smtpHost) return 'smtp';
	return null;
}

export function mailConfigured(): boolean {
	return mailProvider() !== null;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function template(heading: string, lines: string[]): string {
	const body = lines
		.map((line) => `<p style="margin:0 0 12px">${escapeHtml(line)}</p>`)
		.join('');
	return `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"></head>
<body style="font-family:sans-serif;line-height:1.6;color:#1f2937">
<div style="max-width:600px;margin:0 auto;padding:24px">
<h1 style="font-size:20px">শিঘুষ (Shighush)</h1>
<h2 style="font-size:16px">${escapeHtml(heading)}</h2>
${body}
<p style="font-size:13px;color:#6b7280">এটি একটি স্বয়ংক্রিয় বার্তা। গোপন টোকেন কখনো ইমেইলে পাঠানো হয় না।</p>
</div></body></html>`;
}

let smtpTransporter: Transporter | null = null;
function getSmtp(): Transporter {
	if (!smtpTransporter) {
		smtpTransporter = nodemailer.createTransport({
			host: config.mail.smtpHost,
			port: config.mail.smtpPort,
			secure: config.mail.smtpSecure,
			auth:
				config.mail.smtpUser && config.mail.smtpPass
					? { user: config.mail.smtpUser, pass: config.mail.smtpPass }
					: undefined,
			connectionTimeout: 10_000,
			socketTimeout: 15_000,
		});
	}
	return smtpTransporter;
}

async function logAttempt(entry: {
	type: string;
	recipient: string;
	subject: string;
	status: MailStatus;
	provider?: 'resend' | 'smtp';
	providerMessageId?: string;
	error?: string;
	caseId?: string;
}): Promise<void> {
	try {
		await NotificationLog.create(entry);
	} catch (err) {
		logger.warn({ err }, 'notification log write failed');
	}
}

export async function sendMail(input: {
	type: string;
	to?: string;
	subject: string;
	heading: string;
	lines: string[];
	caseId?: string;
}): Promise<MailResult> {
	const to = input.to?.trim().toLowerCase();
	if (!to) {
		await logAttempt({
			type: input.type,
			recipient: '',
			subject: input.subject,
			status: 'skipped_no_recipient',
			caseId: input.caseId,
		});
		return { status: 'skipped_no_recipient' };
	}

	const provider = mailProvider();
	if (!provider) {
		logger.warn(
			{ type: input.type },
			'mail not configured (set RESEND_API_KEY or SMTP_HOST); notification not sent',
		);
		await logAttempt({
			type: input.type,
			recipient: to,
			subject: input.subject,
			status: 'not_configured',
			caseId: input.caseId,
		});
		return { status: 'not_configured' };
	}

	const html = template(input.heading, input.lines);
	try {
		let messageId: string | undefined;
		if (provider === 'resend') {
			const resend = new Resend(config.mail.resendApiKey);
			const { data, error } = await resend.emails.send({
				from: config.mail.fromEmail,
				to,
				subject: input.subject,
				html,
			});
			if (error) throw new Error(error.message || 'Resend send failed');
			messageId = data?.id;
		} else {
			const info = await getSmtp().sendMail({
				from: config.mail.fromEmail,
				to,
				subject: input.subject,
				html,
			});
			messageId = info.messageId;
		}
		await logAttempt({
			type: input.type,
			recipient: to,
			subject: input.subject,
			status: 'sent',
			provider,
			providerMessageId: messageId,
			caseId: input.caseId,
		});
		return { status: 'sent', provider };
	} catch (err) {
		const message = err instanceof Error ? err.message : 'mail send failed';
		logger.warn({ type: input.type, provider }, 'mail send failed');
		await logAttempt({
			type: input.type,
			recipient: to,
			subject: input.subject,
			status: 'failed',
			provider,
			error: message.slice(0, 500),
			caseId: input.caseId,
		});
		return { status: 'failed', provider };
	}
}

/* ------------------------- notification triggers ------------------------- */

const STATUS_LABELS: Record<string, string> = {
	received: 'জমা গৃহীত',
	submitted: 'জমা গৃহীত',
	needs_info: 'অতিরিক্ত তথ্য প্রয়োজন',
	under_review: 'পর্যালোচনা চলছে',
	awaiting_redaction: 'রিডাকশনের জন্য অপেক্ষারত',
	published: 'প্রকাশিত',
	rejected: 'প্রত্যাখ্যাত',
	archived: 'আর্কাইভড',
	removed: 'সরানো হয়েছে',
	resolved: 'সমাধান হয়েছে',
};

export const statusLabelBn = (status: string): string =>
	STATUS_LABELS[status] ?? status;

/** Staff alert on report status change (reporter has no account/email). */
export function notifyReportStatusChange(input: {
	caseId: string;
	from: string;
	to: string;
}): Promise<MailResult> {
	return sendMail({
		type: 'report_status_change',
		to: config.mail.adminEmail,
		subject: `নথির অবস্থা বদলেছে - ${input.caseId}`,
		heading: 'নথির অবস্থা বদলেছে',
		lines: [
			`কেস আইডি: ${input.caseId}`,
			`আগের অবস্থা: ${statusLabelBn(input.from)}`,
			`নতুন অবস্থা: ${statusLabelBn(input.to)}`,
		],
		caseId: input.caseId,
	});
}

export function notifyAppealDecision(input: {
	caseId: string;
	contactEmail?: string;
	status: 'upheld' | 'rejected' | 'in_review';
	resolution?: string;
}): Promise<MailResult> {
	const decision =
		input.status === 'upheld'
			? 'আপনার আপিল গৃহীত হয়েছে।'
			: input.status === 'rejected'
				? 'আপনার আপিল খারিজ হয়েছে।'
				: 'আপনার আপিলের পর্যালোচনা চলছে।';
	return sendMail({
		type: 'appeal_decision',
		to: input.contactEmail,
		subject: `আপিলের সিদ্ধান্ত - ${input.caseId}`,
		heading: 'আপিলের সিদ্ধান্ত',
		lines: [
			decision,
			`কেস আইডি: ${input.caseId}`,
			...(input.resolution ? [`সিদ্ধান্তের বিবরণ: ${input.resolution}`] : []),
		],
		caseId: input.caseId,
	});
}

export function notifyInstitutionResponse(input: {
	caseId: string;
	institutionName?: string;
}): Promise<MailResult> {
	return sendMail({
		type: 'institution_response',
		to: config.mail.adminEmail,
		subject: `প্রতিষ্ঠানের জবাব যুক্ত হয়েছে - ${input.caseId}`,
		heading: 'প্রতিষ্ঠানের জবাব যুক্ত হয়েছে',
		lines: [
			`কেস আইডি: ${input.caseId}`,
			...(input.institutionName
				? [`প্রতিষ্ঠান: ${input.institutionName}`]
				: []),
			'জবাবটি নথির প্রকাশ্য পৃষ্ঠায় দেখা যাবে।',
		],
		caseId: input.caseId,
	});
}

export function notifyAdminNewAppealOrFlag(input: {
	kind: 'appeal' | 'flag';
	caseId: string;
}): Promise<MailResult> {
	return sendMail({
		type: input.kind === 'appeal' ? 'appeal_received' : 'flag_received',
		to: config.mail.adminEmail,
		subject:
			input.kind === 'appeal'
				? `নতুন আপিল - ${input.caseId}`
				: `নতুন ফ্ল্যাগ - ${input.caseId}`,
		heading: input.kind === 'appeal' ? 'নতুন আপিল জমা হয়েছে' : 'নতুন ফ্ল্যাগ জমা হয়েছে',
		lines: [`কেস আইডি: ${input.caseId}`, 'ড্যাশবোর্ডে গিয়ে পর্যালোচনা করুন।'],
		caseId: input.caseId,
	});
}

/** Staff alert on a brand-new report submission (no narrative/PII in mail). */
export function notifyAdminNewReport(input: {
	caseId: string;
	category: string;
	area?: string;
}): Promise<MailResult> {
	return sendMail({
		type: 'report_received',
		to: config.mail.adminEmail,
		subject: `নতুন অভিযোগ - ${input.caseId}`,
		heading: 'নতুন অভিযোগ জমা হয়েছে',
		lines: [
			`কেস আইডি: ${input.caseId}`,
			`ধরন: ${input.category}`,
			...(input.area ? [`এলাকা: ${input.area}`] : []),
			'ড্যাশবোর্ডে গিয়ে পর্যালোচনা করুন।',
		],
		caseId: input.caseId,
	});
}

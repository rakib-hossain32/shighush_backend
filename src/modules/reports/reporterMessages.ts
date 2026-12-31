/**
 * Reporter inbox: the private moderator ↔ reporter thread behind the
 * Case ID + secret token. This is deliberately separate from the
 * staff-only `moderatorNote`/`moderatorNotes` (internal reasoning,
 * never returned to the reporter). Only messages recorded here are
 * reporter-facing, and only the token holder (track endpoint) or
 * scoped staff can read them.
 */

export const REPORTER_MESSAGE_MAX = 100;
export const REPORTER_MESSAGE_BODY_MAX = 3000;

export type ReporterMessageFrom = 'moderator' | 'reporter';
export type ReporterMessageKind =
	| 'status_decision'
	| 'needs_info'
	| 'moderator_message'
	| 'reporter_reply'
	| 'appeal_decision';

export interface ReporterMessageLike {
	_id?: unknown;
	from: string;
	body: string;
	kind?: string;
	at?: Date;
}

export interface ReporterMessageView {
	id: string;
	from: ReporterMessageFrom;
	body: string;
	kind: string;
	at: string;
}

/** Statuses in which the token holder may still add information. */
export const REPORTER_REPLY_STATUSES = [
	'received',
	'submitted',
	'needs_info',
	'under_review',
	'awaiting_redaction',
	'published',
	'resolved',
] as const;

export function canReporterReply(status: string): boolean {
	return (REPORTER_REPLY_STATUSES as readonly string[]).includes(status);
}

/** Statuses a public appeal may be filed against (publicly visible). */
export const APPEALABLE_REPORT_STATUSES = [
	'published',
	'resolved',
	'archived',
] as const;

export function isAppealableStatus(status: string): boolean {
	return (APPEALABLE_REPORT_STATUSES as readonly string[]).includes(status);
}

export function transformReporterMessages(
	messages: ReporterMessageLike[] | undefined,
): ReporterMessageView[] {
	return (messages ?? [])
		.filter((message) => message && typeof message.body === 'string' && message.body.trim())
		.map((message, index) => ({
			id: String(message._id ?? `msg-${index}`),
			from: (message.from === 'reporter'
				? 'reporter'
				: 'moderator') as ReporterMessageFrom,
			body: message.body,
			kind: message.kind || 'moderator_message',
			at:
				message.at instanceof Date
					? message.at.toISOString()
					: message.at
						? new Date(message.at).toISOString()
						: new Date(0).toISOString(),
		}))
		.sort((a, b) => a.at.localeCompare(b.at));
}

/** Latest moderator → reporter body, or null when none was ever sent. */
export function latestModeratorMessage(
	messages: ReporterMessageLike[] | undefined,
): string | null {
	const views = transformReporterMessages(messages).filter(
		(message) => message.from === 'moderator',
	);
	return views.length > 0 ? views[views.length - 1].body : null;
}

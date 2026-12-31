import ApiError from '@/shared/errors/ApiError';
import type { ReportStatus } from '@/modules/reports/report.model';

/**
 * Moderation state machine + access policy.
 *
 * Statuses and reachable transitions (every model status is reachable):
 *  active:    received | submitted | needs_info | under_review |
 *             awaiting_redaction
 *             -> under_review | needs_info | awaiting_redaction |
 *                published | rejected | archived
 *  published: -> resolved | archived | removed   (Admin only)
 *  terminal:  rejected | removed | archived | resolved (no transitions)
 *
 * Decision access: Admin anywhere; a Moderator only on reports assigned
 * to them. Read access is wider (see canReadReport): a Moderator may
 * read assigned + unassigned + published reports, never another
 * moderator's unpublished work.
 */

export const ACTIVE_REPORT_STATUSES: ReportStatus[] = [
	'received',
	'submitted',
	'needs_info',
	'under_review',
	'awaiting_redaction',
];

export const TERMINAL_REPORT_STATUSES: ReportStatus[] = [
	'rejected',
	'removed',
	'archived',
	'resolved',
];

const ACTIVE_TRANSITIONS: ReportStatus[] = [
	'under_review',
	'needs_info',
	'awaiting_redaction',
	'published',
	'rejected',
	'archived',
];

const PUBLISHED_TRANSITIONS: ReportStatus[] = [
	'resolved',
	'archived',
	'removed',
];

type ReviewableReport = {
	status: string;
	publishedAt?: unknown;
	assignedTo?: { toString(): string } | null;
};
type Actor = { id: string; role: string };

export function isAssignedTo(
	report: ReviewableReport,
	actor: Actor,
): boolean {
	return report.assignedTo?.toString() === actor.id;
}

export function isUnassigned(report: ReviewableReport): boolean {
	return !report.assignedTo;
}

/** Internal (raw narrative, notes, PII findings) visibility. */
export function canViewInternal(
	report: ReviewableReport,
	actor: Actor | undefined,
): boolean {
	if (!actor) return false;
	if (actor.role === 'Admin') return true;
	return (
		actor.role === 'Moderator' &&
		(isAssignedTo(report, actor) || isUnassigned(report))
	);
}

/** Read scope: public=published; Moderator=assigned+unassigned+published; Admin=all. */
export function canReadReport(
	report: ReviewableReport,
	actor: Actor | undefined,
): boolean {
	if (report.status === 'published') return true;
	return canViewInternal(report, actor);
}

/**
 * Mongo filter fragment enforcing the moderator read scope in list
 * queries. Returns null for Admin (unrestricted) — public callers use
 * their own published-only filter.
 */
export function moderatorReadScope(actor: Actor): Record<string, unknown> {
	return {
		$or: [
			{ assignedTo: actor.id },
			{ assignedTo: null },
			{ assignedTo: { $exists: false } },
			{ status: 'published' },
		],
	};
}

export function assertReviewAccess(
	report: ReviewableReport,
	actor: Actor,
): void {
	if (
		actor.role !== 'Admin' &&
		(actor.role !== 'Moderator' || !isAssignedTo(report, actor))
	) {
		throw new ApiError(
			403,
			'শুধু দায়িত্বপ্রাপ্ত মডারেটর এই নথির সিদ্ধান্ত নিতে পারবেন।',
			true,
			true,
			'FORBIDDEN',
		);
	}
}

/** Report is still in the active moderation queue. */
export function assertActiveReport(report: ReviewableReport): void {
	if (!ACTIVE_REPORT_STATUSES.includes(report.status as ReportStatus)) {
		throw new ApiError(
			409,
			'এই নথির পর্যালোচনা শেষ হয়েছে। আবার সিদ্ধান্ত পরিবর্তন করা যাবে না।',
			true,
			true,
			'REPORT_NOT_ACTIVE',
		);
	}
}

export function assertDecisionAllowed(
	report: ReviewableReport,
	actor: Actor,
	status: string,
): void {
	assertReviewAccess(report, actor);
	const current = report.status as ReportStatus;
	const target = status as ReportStatus;

	if (TERMINAL_REPORT_STATUSES.includes(current)) {
		throw new ApiError(
			409,
			'এই নথির পর্যালোচনা শেষ হয়েছে। আবার সিদ্ধান্ত পরিবর্তন করা যাবে না।',
			true,
			true,
			'REPORT_NOT_ACTIVE',
		);
	}
	if (current === 'published') {
		if (!PUBLISHED_TRANSITIONS.includes(target)) {
			throw new ApiError(
				409,
				'প্রকাশিত নথি শুধু সমাধান, আর্কাইভ বা অপসারণ করা যাবে।',
				true,
				true,
				'INVALID_TRANSITION',
			);
		}
		if (actor.role !== 'Admin') {
			throw new ApiError(
				403,
				'প্রকাশিত নথির অবস্থা শুধু অ্যাডমিন বদলাতে পারবেন।',
				true,
				true,
				'FORBIDDEN',
			);
		}
		return;
	}
	// Active queue
	if (!ACTIVE_TRANSITIONS.includes(target)) {
		throw new ApiError(
			400,
			'অবৈধ মডারেশন সিদ্ধান্ত।',
			true,
			true,
			'INVALID_TRANSITION',
		);
	}
}

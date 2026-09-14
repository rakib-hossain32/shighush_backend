import ApiError from './ApiError';

export const ACTIVE_REPORT_STATUSES = ['received', 'submitted', 'needs_info', 'under_review', 'awaiting_redaction'];

type ReviewableReport = { status: string; publishedAt?: unknown; assignedTo?: { toString(): string } | null };
type Actor = { id: string; role: string };

export function assertReviewAccess(report: ReviewableReport, actor: Actor) {
	if (actor.role !== 'Admin' && (actor.role !== 'Moderator' || report.assignedTo?.toString() !== actor.id)) {
		throw new ApiError(403, 'শুধু দায়িত্বপ্রাপ্ত মডারেটর এই নথির সিদ্ধান্ত নিতে পারবেন।');
	}
}

export function assertActiveReport(report: ReviewableReport) {
	if (report.publishedAt || !ACTIVE_REPORT_STATUSES.includes(report.status)) {
		throw new ApiError(409, 'এই নথির পর্যালোচনা শেষ হয়েছে। আবার প্রকাশ বা সিদ্ধান্ত পরিবর্তন করা যাবে না।');
	}
}

export function assertDecisionAllowed(report: ReviewableReport, actor: Actor, status: string) {
	assertReviewAccess(report, actor);
	if (status === 'removed') {
		if (actor.role !== 'Admin') throw new ApiError(403, 'শুধু অ্যাডমিন প্রকাশিত নথি সরাতে পারবেন।');
		if (!['published', 'resolved'].includes(report.status)) throw new ApiError(409, 'শুধু প্রকাশিত নথি সরানো যাবে।');
		return;
	}
	assertActiveReport(report);
	if (!['under_review', 'published', 'rejected'].includes(status)) throw new ApiError(400, 'অবৈধ মডারেশন সিদ্ধান্ত।');
}

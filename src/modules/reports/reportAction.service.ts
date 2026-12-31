import type { Types } from 'mongoose';
import Report from '@/modules/reports/report.model';
import type { ReportAction } from '@/shared/domain/enums';
import { recordStatusEvent } from '@/modules/reports/timeline';
import { recomputeInstitutionCounts } from '@/modules/institutions/institutionLink.service';
import { recomputePersonCountsForAccusedName } from '@/modules/people/personLink.service';
import { isAppealableStatus } from '@/modules/reports/reporterMessages';
import { can } from '@/modules/auth/auth.middleware';
import ApiError from '@/shared/errors/ApiError';
import { Constants } from '@/shared/config/constants';

/**
 * Apply an EXPLICIT staff appeal/flag decision to the report itself.
 *  - remove:        publicly visible report leaves the public surface
 *                   (status removed; the record is kept, never deleted)
 *  - redact_review: publicly visible report returns to under_review
 *                   for redaction (leaves the public surface until
 *                   re-published)
 *  - none:          report untouched
 *
 * Applies to every publicly visible status (published / resolved /
 * archived — the same set appeals may be filed against). A report
 * already off the public surface is left as-is and `applied:false`
 * is returned so callers/UI never claim an effect that did not happen.
 */
export async function applyReportAction(input: {
	reportId: Types.ObjectId | string;
	action: ReportAction;
	actorId: string;
	actorRole: 'Admin' | 'Moderator';
	source: 'appeal' | 'flag';
}): Promise<{ from: string; to: string; applied: boolean } | null> {
	// Defence in depth: `remove` is the Admin-only `report:remove`
	// capability wherever it is reached from. Appeal/flag handling is
	// open to Moderators, so without this check the appeal/flag path
	// was a removal bypass around the published-transition policy.
	// A Moderator may still redact_review (immediate privacy takedown
	// into the queue) or choose none.
	if (input.action === 'remove' && !can(input.actorRole, 'report:remove')) {
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'প্রকাশিত নথি সরানো (remove) শুধু অ্যাডমিন করতে পারবেন। মডারেটর হিসেবে redact_review বেছে নিন অথবা অ্যাডমিনকে জানান।',
			[
				{
					field: 'reportAction',
					message: 'remove-এর জন্য report:remove অনুমতি প্রয়োজন',
				},
			],
			true,
			'REPORT_REMOVE_FORBIDDEN',
		);
	}
	const report = await Report.findById(input.reportId);
	if (!report) return null;
	const from = report.status;
	if (input.action === 'none') return { from, to: from, applied: false };

	const to = input.action === 'remove' ? 'removed' : 'under_review';
	if (isAppealableStatus(report.status)) {
		report.status = to as typeof report.status;
		// Back into the queue means no longer published; the history
		// event below preserves the record. Re-publication sets a fresh
		// publishedAt.
		if (to === 'under_review') report.publishedAt = undefined;
		recordStatusEvent(report, to, {
			note:
				input.action === 'remove'
					? 'আপিল/ফ্ল্যাগ পর্যালোচনায় সরানো হয়েছে'
					: 'আপিল/ফ্ল্যাগ পর্যালোচনায় পুনঃরিডাকশনের জন্য ফেরত পাঠানো হয়েছে',
			source: input.source,
			actorId: input.actorId,
		});
		await report.save();
		await recomputeInstitutionCounts(report.institutionId);
		await recomputePersonCountsForAccusedName(
			report.accusedName,
			input.actorId,
		);
		return { from, to, applied: true };
	}
	return { from, to: from, applied: false };
}

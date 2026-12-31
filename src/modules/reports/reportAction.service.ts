import type { Types } from 'mongoose';
import Report from '@/modules/reports/report.model';
import type { ReportAction } from '@/shared/domain/enums';
import { recordStatusEvent } from '@/modules/reports/timeline';
import { recomputeInstitutionCounts } from '@/modules/institutions/institutionLink.service';
import { recomputePersonCountsForAccusedName } from '@/modules/people/personLink.service';

/**
 * Apply a staff appeal/flag decision to the report itself.
 *  - remove:        published report leaves the public surface (status removed)
 *  - redact_review: published report returns to under_review for redaction
 *                   (also leaves the public surface until re-published)
 *  - none:          report untouched
 * Returns the report's status before/after, or null if report is gone.
 */
export async function applyReportAction(input: {
	reportId: Types.ObjectId | string;
	action: ReportAction;
	actorId: string;
	source: 'appeal' | 'flag';
}): Promise<{ from: string; to: string } | null> {
	const report = await Report.findById(input.reportId);
	if (!report) return null;
	const from = report.status;
	if (input.action === 'none') return { from, to: from };

	const to = input.action === 'remove' ? 'removed' : 'under_review';
	// Only a published report changes state; unpublished ones are already
	// off the public surface and stay in the moderation queue as-is.
	if (report.status === 'published') {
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
		await recomputePersonCountsForAccusedName(report.accusedName);
		return { from, to };
	}
	return { from, to: from };
}

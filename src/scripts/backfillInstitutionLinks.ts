import '@/shared/config/env';
import mongoose from 'mongoose';
import config from '@/shared/config/environment';
import Report from '@/modules/reports/report.model';
import Institution from '@/modules/institutions/institution.model';
import Appeal from '@/modules/appeals/appeal.model';
import Flag from '@/modules/flags/flag.model';
import {
	normaliseAppealReason,
	normaliseAppealStatus,
	normaliseFlagReason,
} from '@/shared/domain/enums';
import {
	resolveInstitutionId,
	recomputeInstitutionCounts,
} from '@/modules/institutions/institutionLink.service';

/**
 * One-time Phase 2 backfill. DRY RUN by default; pass --apply to write.
 *
 *  pnpm backfill:phase2           # report what would change
 *  pnpm backfill:phase2 --apply   # apply
 *
 * Does, idempotently:
 *  1. Links unlinked reports to institutions (exact unique name match).
 *  2. Recomputes institution reportCount/verifiedReportCount (published).
 *  3. Seeds statusHistory from createdAt/publishedAt where missing.
 *  4. Normalises legacy appeal/flag enum values to the canonical set.
 *  5. Fills flag.caseId from its report.
 */
async function main(): Promise<void> {
	const apply = process.argv.includes('--apply');
	await mongoose.connect(config.mongodbUri);
	console.log(apply ? 'APPLY mode' : 'DRY RUN (pass --apply to write)');

	// 1. Institution links
	const unlinked = await Report.find({
		$or: [{ institutionId: { $exists: false } }, { institutionId: null }],
		institutionNameUnknown: { $ne: true },
	}).select('_id caseId institutionName');
	let linked = 0;
	for (const report of unlinked) {
		const institutionId = await resolveInstitutionId({
			institutionName: report.institutionName,
		});
		if (!institutionId) continue;
		linked += 1;
		console.log(`link ${report.caseId} -> institution ${institutionId}`);
		if (apply) {
			await Report.updateOne({ _id: report._id }, { $set: { institutionId } });
		}
	}
	console.log(`reports linkable: ${linked}/${unlinked.length} unlinked`);

	// 2. Counters
	const institutions = await Institution.find().select('_id slug');
	if (apply) {
		for (const inst of institutions) await recomputeInstitutionCounts(inst._id);
	}
	console.log(`institution counters ${apply ? 'recomputed' : 'would recompute'}: ${institutions.length}`);

	// 3. statusHistory seed
	const noHistory = await Report.find({
		$or: [{ statusHistory: { $exists: false } }, { statusHistory: { $size: 0 } }],
	}).select('_id caseId status createdAt publishedAt');
	for (const report of noHistory) {
		const history: Array<Record<string, unknown>> = [
			{
				status: 'received',
				note: 'অভিযোগ নথিভুক্ত হয়েছে',
				source: 'backfill',
				at: report.createdAt,
			},
		];
		if (report.publishedAt) {
			history.push({
				status: 'published',
				note: 'যাচাই করে প্রকাশ করা হয়েছে',
				source: 'backfill',
				at: report.publishedAt,
			});
		}
		if (apply) {
			await Report.updateOne(
				{ _id: report._id },
				{ $set: { statusHistory: history } },
			);
		}
	}
	console.log(`statusHistory ${apply ? 'seeded' : 'would seed'}: ${noHistory.length}`);

	// 4. Canonical enums (raw collection writes bypass enum validation of
	//    the old values, which is exactly what a migration needs)
	const appeals = await Appeal.collection
		.find({
			$or: [
				{ reason: { $in: ['privacy_violation', 'institutional_response'] } },
				{ status: 'resolved' },
			],
		})
		.toArray();
	for (const appeal of appeals) {
		const set: Record<string, string> = {};
		const reason = normaliseAppealReason(appeal.reason);
		const status = normaliseAppealStatus(appeal.status);
		if (reason && reason !== appeal.reason) set.reason = reason;
		if (status && status !== appeal.status) set.status = status;
		if (apply && Object.keys(set).length > 0) {
			await Appeal.collection.updateOne({ _id: appeal._id }, { $set: set });
		}
	}
	console.log(`appeals ${apply ? 'normalised' : 'would normalise'}: ${appeals.length}`);

	const flags = await Flag.collection
		.find({
			reason: {
				$in: ['pii_present', 'false_info', 'spam', 'duplicate', 'inappropriate'],
			},
		})
		.toArray();
	for (const flag of flags) {
		const reason = normaliseFlagReason(flag.reason);
		if (apply && reason) {
			await Flag.collection.updateOne(
				{ _id: flag._id },
				{ $set: { reason } },
			);
		}
	}
	console.log(`flags ${apply ? 'normalised' : 'would normalise'}: ${flags.length}`);

	// 5. flag.caseId
	const flagsNoCase = await Flag.find({
		$or: [{ caseId: { $exists: false } }, { caseId: null }, { caseId: '' }],
	}).select('_id reportId');
	let filled = 0;
	for (const flag of flagsNoCase) {
		const report = await Report.findById(flag.reportId).select('caseId');
		if (!report) continue;
		filled += 1;
		if (apply) {
			await Flag.updateOne({ _id: flag._id }, { $set: { caseId: report.caseId } });
		}
	}
	console.log(`flag caseId ${apply ? 'filled' : 'would fill'}: ${filled}`);

	await mongoose.disconnect();
	console.log('done');
}

main().catch((err) => {
	console.error('backfill failed:', err instanceof Error ? err.message : err);
	process.exit(1);
});

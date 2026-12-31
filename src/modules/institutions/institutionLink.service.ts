import { Types } from 'mongoose';
import Institution from '@/modules/institutions/institution.model';
import Report from '@/modules/reports/report.model';
import { escapeRegExp } from '@/shared/lib/pagination';

/**
 * Report ↔ institution linking.
 *
 * Resolution order (safest first): explicit institutionId that exists →
 * exact institutionSlug → exact normalised name match against nameBn/nameEn
 * when exactly ONE institution matches. Ambiguous or unknown names stay
 * unlinked and surface in the admin candidates list instead of guessing.
 */

export function normaliseName(value: string | undefined | null): string {
	return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function resolveInstitutionId(input: {
	institutionId?: string;
	institutionSlug?: string;
	institutionName?: string;
	institutionNameUnknown?: boolean;
}): Promise<Types.ObjectId | undefined> {
	if (input.institutionNameUnknown) return undefined;

	if (input.institutionId && Types.ObjectId.isValid(input.institutionId)) {
		const found = await Institution.findById(input.institutionId).select('_id');
		if (found) return found._id;
	}
	if (input.institutionSlug?.trim()) {
		const found = await Institution.findOne({
			slug: input.institutionSlug.trim().toLowerCase(),
		}).select('_id');
		if (found) return found._id;
	}
	const name = normaliseName(input.institutionName);
	if (name.length >= 3) {
		// Exact (case/whitespace-insensitive) name match, bounded query:
		// anchored escaped regex on nameBn/nameEn, at most 5 rows, then
		// normalised comparison in memory. Ambiguity stays unlinked.
		const flexible = name.split(' ').map(escapeRegExp).join('\\s+');
		const pattern = new RegExp(`^\\s*${flexible}\\s*$`, 'i');
		const institutions = await Institution.find({
			$or: [{ nameBn: pattern }, { nameEn: pattern }],
		})
			.select('_id nameBn nameEn')
			.limit(5)
			.lean();
		const matches = institutions.filter(
			(inst) =>
				normaliseName(inst.nameBn) === name ||
				normaliseName(inst.nameEn) === name,
		);
		if (matches.length === 1) return matches[0]._id;
	}
	return undefined;
}

/**
 * Recompute the stored counters from the real linked reports so list sort
 * order stays truthful. Public counts = published reports only;
 * verifiedReportCount = published with a verification level above unverified.
 * Read paths also aggregate live, so a stale counter can never mislead.
 */
export async function recomputeInstitutionCounts(
	institutionId: Types.ObjectId | string | undefined | null,
): Promise<void> {
	if (!institutionId) return;
	const [reportCount, verifiedReportCount] = await Promise.all([
		Report.countDocuments({ institutionId, status: 'published' }),
		Report.countDocuments({
			institutionId,
			status: 'published',
			verificationLevel: { $ne: 'unverified' },
		}),
	]);
	await Institution.updateOne(
		{ _id: institutionId },
		{ $set: { reportCount, verifiedReportCount } },
	);
}

/** Live public counts for a set of institutions, keyed by id string. */
export async function liveInstitutionCounts(
	ids: Array<Types.ObjectId | string>,
): Promise<Map<string, { reportCount: number; verifiedReportCount: number }>> {
	const map = new Map<string, { reportCount: number; verifiedReportCount: number }>();
	if (ids.length === 0) return map;
	const rows = await Report.aggregate([
		{
			$match: {
				institutionId: { $in: ids.map((id) => new Types.ObjectId(String(id))) },
				status: 'published',
			},
		},
		{
			$group: {
				_id: '$institutionId',
				reportCount: { $sum: 1 },
				verifiedReportCount: {
					$sum: { $cond: [{ $ne: ['$verificationLevel', 'unverified'] }, 1, 0] },
				},
			},
		},
	]);
	for (const row of rows) {
		map.set(String(row._id), {
			reportCount: row.reportCount,
			verifiedReportCount: row.verifiedReportCount,
		});
	}
	return map;
}

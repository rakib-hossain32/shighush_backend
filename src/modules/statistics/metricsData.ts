import { Types } from 'mongoose';
import Evidence from '@/modules/evidence/evidence.model';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import type {
	EvidenceSets,
	MetricResponseRow,
} from '@/shared/lib/reportMetrics';

/**
 * Evidence/response presence for a set of report ids, for the shared
 * metrics maths. Counts only — no evidence file data and no response
 * bodies leave through here.
 */
export async function loadEvidenceSets(
	reportIds: Array<Types.ObjectId | string>,
): Promise<EvidenceSets> {
	const sets: EvidenceSets = {
		any: new Set(),
		public: new Set(),
		verified: new Set(),
	};
	if (reportIds.length === 0) return sets;
	const rows = await Evidence.find({ reportId: { $in: reportIds } })
		.select('reportId visibility verified')
		.lean();
	for (const row of rows) {
		const id = String(row.reportId);
		sets.any.add(id);
		if (row.visibility === 'redacted_public') sets.public.add(id);
		if (row.verified === true) sets.verified.add(id);
	}
	return sets;
}

/** Published institution responses attached to these reports. */
export async function loadPublishedResponses(
	reportIds: Array<Types.ObjectId | string>,
): Promise<MetricResponseRow[]> {
	if (reportIds.length === 0) return [];
	const rows = await InstitutionResponse.find({
		reportId: { $in: reportIds },
		status: 'published',
	})
		.select('reportId verified respondedAt')
		.lean();
	return rows.map((row) => ({
		reportId: row.reportId,
		verified: row.verified,
		respondedAt: row.respondedAt,
	}));
}

/** Per-report evidence/response counts (for list rows that show badges). */
export async function loadEvidenceResponseCounts(
	reportIds: Array<Types.ObjectId | string>,
): Promise<
	Map<
		string,
		{
			evidenceCount: number;
			publicEvidenceCount: number;
			responseCount: number;
		}
	>
> {
	const map = new Map<
		string,
		{
			evidenceCount: number;
			publicEvidenceCount: number;
			responseCount: number;
		}
	>();
	if (reportIds.length === 0) return map;
	const entry = (id: string) => {
		let row = map.get(id);
		if (!row) {
			row = {
				evidenceCount: 0,
				publicEvidenceCount: 0,
				responseCount: 0,
			};
			map.set(id, row);
		}
		return row;
	};
	const [evidenceRows, responseRows] = await Promise.all([
		Evidence.find({ reportId: { $in: reportIds } })
			.select('reportId visibility')
			.lean(),
		InstitutionResponse.find({
			reportId: { $in: reportIds },
			status: 'published',
		})
			.select('reportId')
			.lean(),
	]);
	for (const row of evidenceRows) {
		const counts = entry(String(row.reportId));
		counts.evidenceCount += 1;
		if (row.visibility === 'redacted_public')
			counts.publicEvidenceCount += 1;
	}
	for (const row of responseRows) {
		entry(String(row.reportId)).responseCount += 1;
	}
	return map;
}

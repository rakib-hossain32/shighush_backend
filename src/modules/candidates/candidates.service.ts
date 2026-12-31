import Report from '@/modules/reports/report.model';
import { normaliseName } from '@/modules/institutions/institutionLink.service';
import { escapeRegExp } from '@/shared/lib/pagination';

/**
 * Unmatched-name aggregation for the admin registry workflow and the
 * public-safe institution mentions list.
 *
 * Candidates (Admin only): names appearing on reports that are not linked
 * to a registry record yet. Mentions (public): published reports only —
 * no unpublished name, caseId or count can leak through this path.
 */

export interface CandidateRow {
	name: string;
	area?: string;
	designation?: string;
	reportCount: number;
	caseIds: string[];
	latestAt?: string;
}

interface GroupRow {
	_id: { name: string; extra?: string };
	reportCount: number;
	caseIds: string[];
	latestAt?: Date;
}

function mergeNormalised(
	rows: GroupRow[],
	exclude: Set<string>,
	extraKey: 'area' | 'designation',
): CandidateRow[] {
	const merged = new Map<string, CandidateRow>();
	for (const row of rows) {
		const name = (row._id.name ?? '').trim();
		if (!name || exclude.has(normaliseName(name))) continue;
		const extra = (row._id.extra ?? '').trim() || undefined;
		const key = `${normaliseName(name)}|${normaliseName(extra)}`;
		const existing = merged.get(key);
		const latestAt = row.latestAt
			? new Date(row.latestAt).toISOString()
			: undefined;
		if (existing) {
			existing.reportCount += row.reportCount;
			existing.caseIds = [...existing.caseIds, ...row.caseIds].slice(0, 10);
			if (latestAt && (!existing.latestAt || latestAt > existing.latestAt)) {
				existing.latestAt = latestAt;
			}
		} else {
			merged.set(key, {
				name,
				[extraKey]: extra,
				reportCount: row.reportCount,
				caseIds: row.caseIds.slice(0, 10),
				latestAt,
			} as CandidateRow);
		}
	}
	return [...merged.values()].sort(
		(a, b) =>
			b.reportCount - a.reportCount ||
			(b.latestAt ?? '').localeCompare(a.latestAt ?? ''),
	);
}

function paginate<T>(rows: T[], page: number, limit: number) {
	const total = rows.length;
	return {
		data: rows.slice((page - 1) * limit, page * limit),
		meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
	};
}

export async function institutionCandidates(input: {
	search?: string;
	page: number;
	limit: number;
	excludeNames: string[];
}) {
	const match: Record<string, unknown> = {
		institutionId: { $exists: false },
		institutionNameUnknown: { $ne: true },
		institutionName: { $nin: [null, ''] },
	};
	// Reports whose institutionId is explicitly null count as unlinked too.
	match.$or = [{ institutionId: { $exists: false } }, { institutionId: null }];
	delete match.institutionId;
	if (input.search) {
		match.institutionName = {
			$regex: escapeRegExp(input.search.slice(0, 120)),
			$options: 'i',
		};
	}
	const rows = (await Report.aggregate([
		{ $match: match },
		{
			$group: {
				_id: { name: '$institutionName', extra: '$area' },
				reportCount: { $sum: 1 },
				caseIds: { $topN: { n: 10, sortBy: { createdAt: -1 }, output: '$caseId' } },
				latestAt: { $max: '$createdAt' },
			},
		},
		{ $sort: { reportCount: -1, latestAt: -1 } },
		// Hard bound: at most 1000 candidate groups are ever materialised.
		{ $limit: 1000 },
		{ $project: { reportCount: 1, latestAt: 1, caseIds: 1 } },
	])) as GroupRow[];
	const exclude = new Set(input.excludeNames.map(normaliseName));
	return paginate(mergeNormalised(rows, exclude, 'area'), input.page, input.limit);
}

/** Public-safe: published reports only, grouped by mentioned institution. */
export async function institutionMentions(input: {
	search?: string;
	page: number;
	limit: number;
}) {
	const match: Record<string, unknown> = {
		status: 'published',
		institutionNameUnknown: { $ne: true },
		institutionName: { $nin: [null, ''] },
	};
	if (input.search) {
		match.institutionName = {
			$regex: escapeRegExp(input.search.slice(0, 120)),
			$options: 'i',
		};
	}
	const rows = (await Report.aggregate([
		{ $match: match },
		{
			$group: {
				_id: { name: '$institutionName', extra: '$area' },
				reportCount: { $sum: 1 },
				caseIds: { $topN: { n: 10, sortBy: { createdAt: -1 }, output: '$caseId' } },
				latestAt: { $max: '$publishedAt' },
			},
		},
		{ $sort: { reportCount: -1, latestAt: -1 } },
		// Hard bound: at most 1000 candidate groups are ever materialised.
		{ $limit: 1000 },
		{ $project: { reportCount: 1, latestAt: 1, caseIds: 1 } },
	])) as GroupRow[];
	return paginate(mergeNormalised(rows, new Set(), 'area'), input.page, input.limit);
}

export async function personCandidates(input: {
	search?: string;
	page: number;
	limit: number;
	excludeNames: string[];
}) {
	const match: Record<string, unknown> = {
		accusedName: { $nin: [null, ''] },
	};
	if (input.search) {
		match.accusedName = {
			$regex: escapeRegExp(input.search.slice(0, 120)),
			$options: 'i',
		};
	}
	const rows = (await Report.aggregate([
		{ $match: match },
		{
			$group: {
				_id: { name: '$accusedName', extra: '$accusedDesignation' },
				reportCount: { $sum: 1 },
				caseIds: { $topN: { n: 10, sortBy: { createdAt: -1 }, output: '$caseId' } },
				latestAt: { $max: '$createdAt' },
			},
		},
		{ $sort: { reportCount: -1, latestAt: -1 } },
		// Hard bound: at most 1000 candidate groups are ever materialised.
		{ $limit: 1000 },
		{ $project: { reportCount: 1, latestAt: 1, caseIds: 1 } },
	])) as GroupRow[];
	const exclude = new Set(input.excludeNames.map(normaliseName));
	return paginate(
		mergeNormalised(rows, exclude, 'designation'),
		input.page,
		input.limit,
	);
}

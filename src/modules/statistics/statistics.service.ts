import Report from '@/modules/reports/report.model';
import Institution from '@/modules/institutions/institution.model';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import {
	CANONICAL_AREAS,
	CANONICAL_AREA_SLUGS,
	PUBLIC_REPORT_STATUSES,
	UNKNOWN_AREA,
	UNKNOWN_AREA_NAME_BN,
	buildTrend,
	computeReportMetrics,
	countBy,
	mentionedInstitutionCount,
	moneyScope,
	summariseMoney,
	toDate,
	trendGranularityForPeriod,
	type MetricReportRow,
	type MoneySummary,
	type TrendBucket,
} from '@/shared/lib/reportMetrics';
import {
	loadEvidenceSets,
	loadPublishedResponses,
} from '@/modules/statistics/metricsData';

/**
 * Statistics overview.
 *
 * Public callers only ever see aggregates over published-ever reports
 * (status `published` or `resolved`, windowed on `publishedAt`), and
 * never accused persons' names. `?scope=all` (which includes
 * unpublished reports, windowed on `createdAt`) and the byAccused
 * breakdown are Admin-only; Moderators and the public get published
 * aggregates with an empty byAccused list.
 *
 * Headline honesty rules (audit 06): the trend respects the selected
 * period, `totals.institutions` counts institutions actually
 * mentioned by the filtered reports (registry size is separate),
 * money averages divide by money-mentioning reports and requested /
 * paid amounts are split, and resolved reports stay in the totals
 * with a byStatus breakdown instead of vanishing.
 */
export interface StatisticsQuery {
	scope?: string;
	period?: string;
}

const PERIODS = ['today', '7d', '30d', '90d', '1y', 'year'];

const METRIC_FIELDS =
	'caseId title category status verificationLevel area institutionId institutionName institutionNameUnknown moneyAmount moneyType officialFee publishedAt createdAt serviceName';

/** Validate a period param and return its start date (undefined = all time). */
function periodStart(
	period: string | undefined,
	now = new Date(),
): Date | undefined {
	// Frontend periods are today|7d|30d|year; 90d|1y kept for API callers.
	if (period !== undefined && !PERIODS.includes(period)) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'অবৈধ period মান।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	if (!period) return undefined;
	if (period === 'today') {
		// Bangladesh calendar day (UTC+6, no DST).
		const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
		dhaka.setUTCHours(0, 0, 0, 0);
		return new Date(dhaka.getTime() - 6 * 60 * 60 * 1000);
	}
	const start = new Date(now);
	if (period === '7d') start.setDate(start.getDate() - 7);
	else if (period === '30d') start.setDate(start.getDate() - 30);
	else if (period === '90d') start.setDate(start.getDate() - 90);
	else start.setFullYear(start.getFullYear() - 1);
	return start;
}

/** Previous equivalent window [start, end) for period comparisons. */
function previousWindow(
	period: string,
	startDate: Date,
	now: Date,
): { start: Date; end: Date } {
	if (period === 'today') {
		// Yesterday, same elapsed time since Dhaka midnight.
		const elapsed = now.getTime() - startDate.getTime();
		const start = new Date(startDate.getTime() - 24 * 60 * 60 * 1000);
		return { start, end: new Date(start.getTime() + elapsed) };
	}
	const duration = now.getTime() - startDate.getTime();
	return { start: new Date(startDate.getTime() - duration), end: startDate };
}

function groupMoney(
	rows: MetricReportRow[],
	keyOf: (row: MetricReportRow) => string | undefined | null,
): Map<string, { count: number; money: MoneySummary }> {
	const groups = new Map<string, MetricReportRow[]>();
	for (const row of rows) {
		const key = keyOf(row);
		if (!key) continue;
		const group = groups.get(key) ?? [];
		group.push(row);
		groups.set(key, group);
	}
	return new Map(
		[...groups.entries()].map(([key, group]) => [
			key,
			{ count: group.length, money: summariseMoney(group) },
		]),
	);
}

export async function getStatistics(
	actor: ActorContext,
	query: StatisticsQuery,
): Promise<ServiceResult> {
	const user = actor.user;
	const isAdmin = user?.role === 'Admin';
	const { scope, period } = query;

	if (scope !== undefined && scope !== 'all' && scope !== 'published') {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'অবৈধ scope মান।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	if (scope === 'all' && !isAdmin) {
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'সব নথির পরিসংখ্যান শুধু অ্যাডমিন দেখতে পারবেন।',
			true,
			true,
			'FORBIDDEN',
		);
	}

	const includeAll = scope === 'all' && isAdmin;
	const dateField = includeAll ? 'createdAt' : 'publishedAt';
	const now = new Date();
	const startDate = periodStart(period, now);

	const baseQuery: Record<string, unknown> = includeAll
		? {}
		: { status: { $in: [...PUBLIC_REPORT_STATUSES] } };
	if (startDate) baseQuery[dateField] = { $gte: startDate };
	else if (!includeAll) baseQuery[dateField] = { $exists: true, $ne: null };

	const fields = isAdmin
		? `${METRIC_FIELDS} accusedName accusedDesignation`
		: METRIC_FIELDS;

	const previous =
		period && startDate ? previousWindow(period, startDate, now) : null;
	const previousQuery: Record<string, unknown> | null = previous
		? {
				...(includeAll
					? {}
					: { status: { $in: [...PUBLIC_REPORT_STATUSES] } }),
				[dateField]: { $gte: previous.start, $lt: previous.end },
			}
		: null;

	const [rows, previousRows, registryInstitutions] = await Promise.all([
		Report.find(baseQuery).select(fields).lean() as Promise<
			MetricReportRow[]
		>,
		previousQuery
			? (Report.find(previousQuery)
					.select('status moneyAmount moneyType officialFee')
					.lean() as Promise<MetricReportRow[]>)
			: Promise.resolve([] as MetricReportRow[]),
		Institution.countDocuments({ status: { $ne: 'archived' } }),
	]);

	const reportIds = rows.map((row) => String(row._id));
	const [evidenceSets, responses] = await Promise.all([
		loadEvidenceSets(reportIds),
		loadPublishedResponses(reportIds),
	]);
	const metrics = computeReportMetrics(rows, {
		now,
		evidence: evidenceSets,
		responses,
	});
	const money = metrics.money;
	const mentioned = mentionedInstitutionCount(rows);

	// Trend respects the selected period; buckets are Dhaka calendar
	// buckets, zero-filled. All-time starts at the earliest report.
	const trendDates = rows
		.map((row) => toDate(includeAll ? row.createdAt : row.publishedAt))
		.filter((date): date is Date => date !== null)
		.sort((a, b) => a.getTime() - b.getTime());
	const trendWindowStart = startDate ?? trendDates[0] ?? now;
	const trendGranularity = trendGranularityForPeriod(
		period,
		trendDates[0] ?? null,
		now,
	);
	const trend = buildTrend(trendDates, {
		granularity: trendGranularity,
		windowStart: trendWindowStart,
		now,
	});

	const byCategoryMoney = groupMoney(rows, (row) => row.category);
	const byCategory = metrics.byCategory.map((row) => ({
		...row,
		totalAmount: byCategoryMoney.get(row.category)?.money.total ?? 0,
		moneyReports: byCategoryMoney.get(row.category)?.money.count ?? 0,
	}));
	const byVerificationMoney = groupMoney(
		rows,
		(row) => row.verificationLevel,
	);
	const byVerification = metrics.byVerification.map((row) => ({
		...row,
		totalAmount: byVerificationMoney.get(row.level)?.money.total ?? 0,
		moneyReports: byVerificationMoney.get(row.level)?.money.count ?? 0,
	}));

	// Areas: canonical rows keep their slug; anything else is bucketed
	// honestly as `unknown` with the raw stored values listed, so the
	// rows always sum to the headline total.
	const areaKeyOf = (row: MetricReportRow) => {
		const area = row.area?.trim() ?? '';
		return CANONICAL_AREA_SLUGS.has(area) ? area : UNKNOWN_AREA;
	};
	const areaGroups = new Map<string, MetricReportRow[]>();
	for (const row of rows) {
		const key = areaKeyOf(row);
		const group = areaGroups.get(key) ?? [];
		group.push(row);
		areaGroups.set(key, group);
	}
	const byAreaAll = [...areaGroups.entries()]
		.map(([area, group]) => {
			const groupMoneySummary = summariseMoney(group);
			const top = countBy(group, (row) => row.category)[0];
			const canonical = CANONICAL_AREAS.find((a) => a.slug === area);
			return {
				area,
				nameBn: canonical?.nameBn ?? UNKNOWN_AREA_NAME_BN,
				isCanonical: Boolean(canonical),
				count: group.length,
				topCategory: top?.key,
				topCategoryCount: top?.count ?? 0,
				verifiedCount: group.filter(
					(row) =>
						row.verificationLevel &&
						row.verificationLevel !== 'unverified',
				).length,
				totalAmount: groupMoneySummary.total,
				moneyReports: groupMoneySummary.count,
				...(area === UNKNOWN_AREA
					? {
							rawAreas: countBy(
								group,
								(row) => row.area?.trim() || '(blank)',
							).map((raw) => ({
								area: raw.key,
								count: raw.count,
							})),
						}
					: {}),
			};
		})
		.sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));
	const byArea = byAreaAll.slice(0, 50);
	const byAreaRemainderRows = byAreaAll.slice(50);
	const byAreaRemainder =
		byAreaRemainderRows.length > 0
			? {
					areas: byAreaRemainderRows.length,
					count: byAreaRemainderRows.reduce(
						(sum, row) => sum + row.count,
						0,
					),
				}
			: null;

	// Institutions: registry-linked reports group by institutionId (with
	// slug for linking); unlinked named mentions group by name and are
	// flagged linked:false. Explicitly-unknown institutions are excluded
	// from the ranking rather than ranking as a fake top institution.
	const institutionGroups = new Map<string, MetricReportRow[]>();
	for (const row of rows) {
		let key: string | null = null;
		if (row.institutionId) key = `id:${String(row.institutionId)}`;
		else if (!row.institutionNameUnknown && row.institutionName?.trim())
			key = `name:${row.institutionName.trim().replace(/\s+/g, ' ').toLowerCase()}`;
		if (!key) continue;
		const group = institutionGroups.get(key) ?? [];
		group.push(row);
		institutionGroups.set(key, group);
	}
	const linkedIds = [...institutionGroups.keys()]
		.filter((key) => key.startsWith('id:'))
		.map((key) => key.slice(3));
	const registryRows =
		linkedIds.length > 0
			? await Institution.find({ _id: { $in: linkedIds } })
					.select('nameBn slug')
					.lean()
			: [];
	const registryById = new Map(
		registryRows.map((row) => [String(row._id), row]),
	);
	const byInstitutionAll = [...institutionGroups.entries()]
		.map(([key, group]) => {
			const groupMoneySummary = summariseMoney(group);
			const linked = key.startsWith('id:');
			const registry = linked
				? registryById.get(key.slice(3))
				: undefined;
			return {
				name: registry?.nameBn ?? group[0].institutionName ?? '',
				...(linked
					? { institutionId: key.slice(3), slug: registry?.slug }
					: {}),
				linked,
				count: group.length,
				totalAmount: groupMoneySummary.total,
				moneyReports: groupMoneySummary.count,
				verifiedCount: group.filter(
					(row) =>
						row.verificationLevel &&
						row.verificationLevel !== 'unverified',
				).length,
			};
		})
		.sort(
			(a, b) =>
				b.count - a.count ||
				b.totalAmount - a.totalAmount ||
				a.name.localeCompare(b.name),
		);
	const byInstitution = byInstitutionAll.slice(0, 10);

	// Accused persons are Admin-only information, even for published
	// reports; everyone else gets an empty list.
	const byAccused = isAdmin
		? (() => {
				const groups = new Map<string, MetricReportRow[]>();
				for (const row of rows) {
					if (
						!row.accusedName?.trim() &&
						!row.accusedDesignation?.trim()
					)
						continue;
					const key = [
						row.accusedName?.trim() || 'নাম অনুল্লিখিত',
						row.accusedDesignation?.trim() || 'পদবী অনুল্লিখিত',
						row.institutionName ?? '',
					].join('\u0000');
					const group = groups.get(key) ?? [];
					group.push(row);
					groups.set(key, group);
				}
				return [...groups.entries()]
					.map(([key, group]) => {
						const [name, designation, institution] =
							key.split('\u0000');
						return {
							name,
							designation,
							institution: institution || undefined,
							count: group.length,
							totalAmount: summariseMoney(group).total,
							category: countBy(group, (row) => row.category)[0]
								?.key,
						};
					})
					.sort(
						(a, b) =>
							b.count - a.count || a.name.localeCompare(b.name),
					)
					.slice(0, 10);
			})()
		: [];

	const byServiceAll = [
		...groupMoney(rows, (row) => row.serviceName?.trim()).entries(),
	]
		.map(([service, group]) => ({
			service,
			count: group.count,
			totalAmount: group.money.total,
			moneyReports: group.money.count,
		}))
		.sort(
			(a, b) =>
				b.count - a.count ||
				b.totalAmount - a.totalAmount ||
				a.service.localeCompare(b.service),
		);
	const byService = byServiceAll.slice(0, 10);

	const previousMoney = summariseMoney(previousRows);
	const previousPeriod = previous
		? {
				startAt: previous.start.toISOString(),
				endAt: previous.end.toISOString(),
				reports: previousRows.length,
				publishedReports: previousRows.filter(
					(row) => row.status === 'published',
				).length,
				resolvedReports: previousRows.filter(
					(row) => row.status === 'resolved',
				).length,
				reportedAmountBdt: previousMoney.total,
				moneyScopeLabel: moneyScope(includeAll ? 'all' : 'published')
					.label,
				moneyReports: previousMoney.count,
			}
		: null;

	const statistics = {
		totals: {
			reports: rows.length,
			publishedReports: metrics.publishedReports,
			resolvedReports: metrics.resolvedReports,
			// Institutions mentioned by the filtered reports (the card
			// label); registry size is reported separately.
			institutions: mentioned,
			mentionedInstitutions: mentioned,
			registryInstitutions,
			evidenceAttachedReports: metrics.evidence.reportsWithEvidence,
			publicEvidenceAttachedReports:
				metrics.evidence.reportsWithPublicEvidence,
			evidenceRate: metrics.evidenceRate,
			publicEvidenceRate: metrics.evidence.publicRate,
			respondedReports: metrics.responses.reportsAnswered,
			institutionResponses: metrics.responses.count,
			responseRate: metrics.responseRate,
			reportedAmountBdt: money.total,
			/** Label for reportedAmountBdt — mentioned money, with scope. */
			moneyLabel: money.labels.total,
			moneyScopeLabel: moneyScope(includeAll ? 'all' : 'published').label,
			moneyReports: money.count,
			// Average over money-mentioning reports only.
			averageAmountBdt: money.average,
			medianAmountBdt: money.median,
			maxAmountBdt: money.max,
			moneyRequestedBdt: money.requested.total,
			moneyPaidBdt: money.paid.total,
			moneyUnknownBdt: money.unknown.total,
			officialFeeTotalBdt: money.officialFeeTotal,
			excessOverOfficialFeeBdt: money.excessOverOfficialFee.total,
			excessOverOfficialFeeReports: money.excessOverOfficialFee.count,
		},
		money,
		/** Scope every money figure above belongs to — label cards with it. */
		moneyScope: moneyScope(includeAll ? 'all' : 'published'),
		byMoneyType: (
			[
				['requested', money.requested],
				['paid', money.paid],
				['unknown', money.unknown],
			] as const
		).map(([type, bucket]) => ({
			type,
			label: money.labels[type],
			...bucket,
		})),
		byStatus: metrics.byStatus,
		byCategory,
		byVerification,
		byArea,
		byAreaRemainder,
		byInstitution,
		byInstitutionRemainder:
			byInstitutionAll.length > byInstitution.length
				? {
						institutions:
							byInstitutionAll.length - byInstitution.length,
						count: byInstitutionAll
							.slice(byInstitution.length)
							.reduce((sum, row) => sum + row.count, 0),
					}
				: null,
		byAccused,
		byService,
		trend,
		trendGranularity,
		previousPeriod,
		generatedAt: now.toISOString(),
		period: period || 'all',
		scope: includeAll ? 'all' : 'published',
		scopeLabel: includeAll
			? 'সব অবস্থার নথি (অপ্রকাশিত, প্রত্যাখ্যাত ও সরানোসহ)'
			: 'প্রকাশিত/নিষ্পত্তি নথি',
		/** Window the numbers describe; dates are publishedAt unless scope=all. */
		window: {
			startAt: startDate ? startDate.toISOString() : null,
			endAt: now.toISOString(),
			dateField,
		},
	};

	return { data: statistics, message: 'পরিসংখ্যান সফলভাবে পাওয়া গেছে' };
}

export interface AreaStatisticRow {
	area: string;
	nameBn: string;
	/** false only for the honest `unknown` bucket of non-canonical areas. */
	isCanonical: boolean;
	areaType?: 'municipality' | 'union';
	total: number;
	byStatus: Record<string, number>;
	byCategory: Record<string, number>;
	byVerification: Record<string, number>;
	topCategory?: string;
	topCategoryCount: number;
	verifiedCount: number;
	verifiedRate: number;
	evidenceAttachedCount: number;
	publicEvidenceCount: number;
	evidenceRate: number;
	respondedCount: number;
	responseRate: number;
	institutionCount: number;
	/** Sum of mentioned money; split lives in `money`. */
	totalAmount: number;
	moneyReports: number;
	medianAmount: number | null;
	money: MoneySummary;
	latestPublishedAt: string | null;
	/** Last 6 Dhaka months, zero-filled. */
	trend: TrendBucket[];
	/** Raw stored area values inside the unknown bucket. */
	rawAreas?: Array<{ area: string; count: number }>;
}

/**
 * GET /statistics/areas — public map aggregation.
 *
 * Counts ALL published-ever reports (published + resolved) grouped by
 * canonical area, server-side, so the map is not capped at the latest
 * 100 reports. All 19 canonical areas are returned zero-filled.
 * Reports whose stored area is not canonical (legacy aliases,
 * `unknown`, blank, free text) are NOT dropped: they land in one
 * explicit `unknown` bucket (`isCanonical: false`, `rawAreas` lists
 * the stored values), so canonical totals + unknown = grand total.
 * Optional ?period=today|7d|30d|90d|1y|year windows on publishedAt.
 */
export async function getAreaStatistics(
	period?: string,
): Promise<ServiceResult> {
	const now = new Date();
	const startDate = periodStart(period, now);
	const match: Record<string, unknown> = {
		status: { $in: [...PUBLIC_REPORT_STATUSES] },
	};
	if (startDate) match.publishedAt = { $gte: startDate };
	else match.publishedAt = { $exists: true, $ne: null };

	const rows = (await Report.find(match)
		.select(METRIC_FIELDS)
		.lean()) as MetricReportRow[];
	const reportIds = rows.map((row) => String(row._id));
	const [evidenceSets, responses] = await Promise.all([
		loadEvidenceSets(reportIds),
		loadPublishedResponses(reportIds),
	]);
	const answeredIds = new Set(responses.map((r) => String(r.reportId)));

	const groups = new Map<string, MetricReportRow[]>();
	for (const area of CANONICAL_AREAS) groups.set(area.slug, []);
	for (const row of rows) {
		const stored = row.area?.trim() ?? '';
		const key = CANONICAL_AREA_SLUGS.has(stored) ? stored : UNKNOWN_AREA;
		const group = groups.get(key) ?? [];
		group.push(row);
		groups.set(key, group);
	}
	// Only surface the unknown bucket when it actually holds reports.
	if ((groups.get(UNKNOWN_AREA)?.length ?? 0) === 0)
		groups.delete(UNKNOWN_AREA);

	const areas: AreaStatisticRow[] = [...groups.entries()]
		.map(([area, group]) => {
			const canonical = CANONICAL_AREAS.find((a) => a.slug === area);
			const money = summariseMoney(group);
			const top = countBy(group, (row) => row.category)[0];
			const total = group.length;
			const rate = (value: number) => (total > 0 ? value / total : 0);
			const verifiedCount = group.filter(
				(row) =>
					row.verificationLevel &&
					row.verificationLevel !== 'unverified',
			).length;
			const evidenceAttachedCount = group.filter((row) =>
				evidenceSets.any.has(String(row._id)),
			).length;
			const publicEvidenceCount = group.filter((row) =>
				evidenceSets.public.has(String(row._id)),
			).length;
			const respondedCount = group.filter((row) =>
				answeredIds.has(String(row._id)),
			).length;
			const publishedDates = group
				.map((row) => toDate(row.publishedAt))
				.filter((date): date is Date => date !== null)
				.sort((a, b) => a.getTime() - b.getTime());
			const byCategory: Record<string, number> = {};
			for (const row of countBy(group, (r) => r.category))
				byCategory[row.key] = row.count;
			const byVerification: Record<string, number> = {};
			for (const row of countBy(group, (r) => r.verificationLevel))
				byVerification[row.key] = row.count;
			const byStatus: Record<string, number> = {};
			for (const row of countBy(group, (r) => r.status))
				byStatus[row.key] = row.count;
			return {
				area,
				nameBn: canonical?.nameBn ?? UNKNOWN_AREA_NAME_BN,
				isCanonical: Boolean(canonical),
				...(canonical ? { areaType: canonical.type } : {}),
				total,
				byStatus,
				byCategory,
				byVerification,
				topCategory: top?.key,
				topCategoryCount: top?.count ?? 0,
				verifiedCount,
				verifiedRate: rate(verifiedCount),
				evidenceAttachedCount,
				publicEvidenceCount,
				evidenceRate: rate(evidenceAttachedCount),
				respondedCount,
				responseRate: rate(respondedCount),
				institutionCount: mentionedInstitutionCount(group),
				totalAmount: money.total,
				moneyReports: money.count,
				medianAmount: money.median,
				money,
				latestPublishedAt:
					publishedDates.length > 0
						? publishedDates[
								publishedDates.length - 1
							].toISOString()
						: null,
				trend: computeReportMetrics(group, { now, trendMonths: 6 })
					.trend,
				...(area === UNKNOWN_AREA
					? {
							rawAreas: countBy(
								group,
								(row) => row.area?.trim() || '(blank)',
							).map((raw) => ({
								area: raw.key,
								count: raw.count,
							})),
						}
					: {}),
			};
		})
		.sort((a, b) => b.total - a.total || a.area.localeCompare(b.area));

	const unknownTotal =
		areas.find((area) => area.area === UNKNOWN_AREA)?.total ?? 0;
	return {
		data: {
			total: rows.length,
			canonicalTotal: rows.length - unknownTotal,
			unknownTotal,
			scope: 'published' as const,
			scopeLabel: 'প্রকাশিত/নিষ্পত্তি নথি',
			moneyScope: moneyScope('published'),
			areas,
			period: period || 'all',
			generatedAt: now.toISOString(),
		},
		message: 'এলাকাভিত্তিক পরিসংখ্যান সফলভাবে পাওয়া গেছে',
	};
}

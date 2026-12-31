/**
 * Shared aggregate maths for the public metrics surfaces
 * (statistics, per-area map counts, institution profiles, person
 * profiles). One implementation so every page defines the same
 * numbers the same way:
 *
 * - Public scope is published-ever: status `published` or `resolved`
 *   (a resolved report was published first; it must not vanish from
 *   the record when it is resolved). `archived`/`removed` and every
 *   moderation-pipeline status stay out of public aggregates.
 * - Money is never one conflated figure: requested / paid / unknown
 *   are split, and averages/medians divide by the reports that
 *   actually mention money, never by all reports.
 * - Evidence rate = reports with at least one evidence row / total.
 *   Public-evidence rate (redacted_public only) is reported beside
 *   it, because private evidence is not publicly checkable.
 * - Response rate = distinct reports with at least one published
 *   institution response / total.
 * - Trend buckets are Asia/Dhaka calendar buckets, zero-filled, and
 *   respect the caller's period window.
 */

export const PUBLIC_REPORT_STATUSES = ['published', 'resolved'] as const;

/** Canonical reportable areas: Shibchar municipality + 18 unions. */
export const CANONICAL_AREAS: ReadonlyArray<{
	slug: string;
	nameBn: string;
	type: 'municipality' | 'union';
}> = [
	{
		slug: 'shibchar-municipality',
		nameBn: 'শিবচর পৌরসভা',
		type: 'municipality',
	},
	{ slug: 'dattapara', nameBn: 'দত্তপাড়া', type: 'union' },
	{ slug: 'ditiyokhondo', nameBn: 'দ্বিতীয়খণ্ড', type: 'union' },
	{ slug: 'nilkhi', nameBn: 'নিলখি', type: 'union' },
	{ slug: 'bandarkhola', nameBn: 'বন্দরখোলা', type: 'union' },
	{ slug: 'charjanajat', nameBn: 'চরজানাজাত', type: 'union' },
	{ slug: 'madbarerchar', nameBn: 'মাদবরেরচর', type: 'union' },
	{ slug: 'panchchar', nameBn: 'পাঁচচর', type: 'union' },
	{ slug: 'sannyasirchar', nameBn: 'সন্ন্যাসীরচর', type: 'union' },
	{ slug: 'kanthalbari', nameBn: 'কাঁঠালবাড়ী', type: 'union' },
	{ slug: 'kutubpur', nameBn: 'কুতুবপুর', type: 'union' },
	{ slug: 'kadirpur', nameBn: 'কাদিরপুর', type: 'union' },
	{ slug: 'bhandarikandi', nameBn: 'ভান্ডারীকান্দি', type: 'union' },
	{ slug: 'beheratala-dakshin', nameBn: 'বহেরাতলা দক্ষিণ', type: 'union' },
	{ slug: 'beheratala-uttar', nameBn: 'বহেরাতলা উত্তর', type: 'union' },
	{ slug: 'banshkandi', nameBn: 'বাঁশকান্দি', type: 'union' },
	{ slug: 'umedpur', nameBn: 'উমেদপুর', type: 'union' },
	{ slug: 'bhadrasan', nameBn: 'ভদ্রাসন', type: 'union' },
	{ slug: 'shiruail', nameBn: 'শিরুয়াইল', type: 'union' },
];

export const CANONICAL_AREA_SLUGS = new Set(CANONICAL_AREAS.map((a) => a.slug));

/** Bucket slug for reports whose stored area is not canonical. */
export const UNKNOWN_AREA = 'unknown';
export const UNKNOWN_AREA_NAME_BN = 'এলাকা উল্লেখ নেই / অন্যান্য';

export interface MetricReportRow {
	_id: unknown;
	caseId?: string;
	title?: string;
	category?: string;
	status?: string;
	verificationLevel?: string;
	area?: string;
	institutionId?: unknown;
	institutionName?: string;
	institutionNameUnknown?: boolean;
	moneyAmount?: number | null;
	moneyType?: string | null;
	officialFee?: number | null;
	publishedAt?: Date | string | null;
	createdAt?: Date | string | null;
	serviceName?: string;
	accusedName?: string;
	accusedDesignation?: string;
}

export interface MetricResponseRow {
	reportId: unknown;
	verified?: boolean;
	respondedAt?: Date | string | null;
}

export interface MoneyBucket {
	/** Reports mentioning money (> 0) in this bucket. */
	count: number;
	total: number;
	/** total / count — null when count is 0, never total / all reports. */
	average: number | null;
	median: number | null;
	max: number | null;
}

export interface MoneySummary extends MoneyBucket {
	requested: MoneyBucket;
	paid: MoneyBucket;
	unknown: MoneyBucket;
	/**
	 * Honest Bengali labels for every money figure: these are amounts
	 * MENTIONED in reports, never verified bribe totals. Clients must
	 * label cards with these (plus the scope label) instead of
	 * inventing "দাবিকৃত/প্রদত্ত ঘুষ" totals.
	 */
	labels: {
		total: string;
		requested: string;
		paid: string;
		unknown: string;
	};
	/** Sum of officialFee over reports that state one. */
	officialFeeTotal: number;
	officialFeeReports: number;
	/** moneyAmount - officialFee where both are present and excess > 0. */
	excessOverOfficialFee: MoneyBucket;
}

export interface TrendBucket {
	/** Bucket key in Asia/Dhaka: hour `YYYY-MM-DDTHH:00`, day/week `YYYY-MM-DD`, month `YYYY-MM`, year `YYYY`. */
	period: string;
	/** ISO instant the bucket starts. */
	bucketStart: string;
	count: number;
	/** True when the window cuts this bucket (first/last, in-progress). */
	partial: boolean;
}

export type TrendGranularity = 'hour' | 'day' | 'week' | 'month' | 'year';

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

export function toDate(value: Date | string | null | undefined): Date | null {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

export function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? sorted[mid]
		: (sorted[mid - 1] + sorted[mid]) / 2;
}

function moneyBucket(amounts: number[]): MoneyBucket {
	const total = amounts.reduce((sum, value) => sum + value, 0);
	return {
		count: amounts.length,
		total,
		average: amounts.length > 0 ? total / amounts.length : null,
		median: median(amounts),
		max: amounts.length > 0 ? Math.max(...amounts) : null,
	};
}

export const MONEY_LABELS = {
	total: 'নথিতে উল্লিখিত মোট অর্থ (যাচাইকৃত নয়)',
	requested: 'দাবিকৃত বলে উল্লিখিত অর্থ',
	paid: 'প্রদত্ত বলে উল্লিখিত অর্থ',
	unknown: 'ধরন অনুল্লিখিত অর্থ',
} as const;

export interface MoneyScope {
	scope: 'all' | 'published';
	/** Bengali scope label to render beside every money figure. */
	label: string;
	statusScope: 'all_statuses' | 'published_or_resolved';
	includesUnpublished: boolean;
	includesRejectedOrRemoved: boolean;
	/** Money figures are report mentions, never verified-only sums. */
	verifiedOnly: false;
	definition: string;
}

/**
 * Scope metadata for money aggregates. `scope=all` (Admin statistics)
 * sums mentions across ALL statuses — unpublished, rejected and
 * removed included — so presenting it as a verified bribe total is
 * false; `published` sums published+resolved mentions only.
 */
export function moneyScope(scope: 'all' | 'published'): MoneyScope {
	return scope === 'all'
		? {
				scope,
				label: 'সব অবস্থার নথিতে উল্লিখিত অর্থ (অপ্রকাশিত, প্রত্যাখ্যাত ও সরানোসহ) — যাচাইকৃত নয়',
				statusScope: 'all_statuses',
				includesUnpublished: true,
				includesRejectedOrRemoved: true,
				verifiedOnly: false,
				definition:
					'সব নথিতে উল্লিখিত অর্থের যোগফল; দাবিকৃত ও প্রদত্ত আলাদাভাবে money.requested / money.paid-এ আছে।',
			}
		: {
				scope,
				label: 'প্রকাশিত/নিষ্পত্তি নথিতে উল্লিখিত অর্থ — যাচাইকৃত নয়',
				statusScope: 'published_or_resolved',
				includesUnpublished: false,
				includesRejectedOrRemoved: false,
				verifiedOnly: false,
				definition:
					'প্রকাশিত ও নিষ্পত্তি নথিতে উল্লিখিত অর্থের যোগফল; দাবিকৃত ও প্রদত্ত আলাদাভাবে money.requested / money.paid-এ আছে।',
			};
}

export function summariseMoney(rows: MetricReportRow[]): MoneySummary {
	const all: number[] = [];
	const byType: Record<'requested' | 'paid' | 'unknown', number[]> = {
		requested: [],
		paid: [],
		unknown: [],
	};
	const excess: number[] = [];
	let officialFeeTotal = 0;
	let officialFeeReports = 0;
	for (const row of rows) {
		const fee =
			typeof row.officialFee === 'number' && row.officialFee >= 0
				? row.officialFee
				: null;
		if (fee !== null) {
			officialFeeTotal += fee;
			officialFeeReports += 1;
		}
		const amount =
			typeof row.moneyAmount === 'number' && row.moneyAmount > 0
				? row.moneyAmount
				: null;
		if (amount === null) continue;
		all.push(amount);
		const type =
			row.moneyType === 'requested' || row.moneyType === 'paid'
				? row.moneyType
				: 'unknown';
		byType[type].push(amount);
		if (fee !== null && amount - fee > 0) excess.push(amount - fee);
	}
	return {
		...moneyBucket(all),
		requested: moneyBucket(byType.requested),
		paid: moneyBucket(byType.paid),
		unknown: moneyBucket(byType.unknown),
		labels: { ...MONEY_LABELS },
		officialFeeTotal,
		officialFeeReports,
		excessOverOfficialFee: moneyBucket(excess),
	};
}

/** Count rows by a string key, sorted count desc then key asc (stable ties). */
export function countBy(
	rows: MetricReportRow[],
	keyOf: (row: MetricReportRow) => string | undefined | null,
): Array<{ key: string; count: number }> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = keyOf(row);
		if (!key) continue;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([key, count]) => ({ key, count }))
		.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/**
 * Distinct institutions mentioned by these reports: registry-linked
 * reports count by institutionId; unlinked reports count by
 * normalised institutionName. Reports that explicitly say the
 * institution is unknown never inflate the count.
 */
export function mentionedInstitutionCount(rows: MetricReportRow[]): number {
	const seen = new Set<string>();
	for (const row of rows) {
		if (row.institutionId) {
			seen.add(`id:${String(row.institutionId)}`);
		} else if (!row.institutionNameUnknown && row.institutionName?.trim()) {
			seen.add(
				`name:${row.institutionName.trim().replace(/\s+/g, ' ').toLowerCase()}`,
			);
		}
	}
	return seen.size;
}

/* ------------------------------------------------------------------ */
/* Dhaka trend buckets                                                 */
/* ------------------------------------------------------------------ */

/** Dhaka wall-clock components, via a +6h shifted UTC date. */
function dhakaShifted(date: Date): Date {
	return new Date(date.getTime() + DHAKA_OFFSET_MS);
}

function truncateDhaka(date: Date, granularity: TrendGranularity): Date {
	const shifted = dhakaShifted(date);
	if (granularity === 'hour') shifted.setUTCMinutes(0, 0, 0);
	else if (granularity === 'day' || granularity === 'week')
		shifted.setUTCHours(0, 0, 0, 0);
	else if (granularity === 'month') {
		shifted.setUTCDate(1);
		shifted.setUTCHours(0, 0, 0, 0);
	} else {
		shifted.setUTCMonth(0, 1);
		shifted.setUTCHours(0, 0, 0, 0);
	}
	return new Date(shifted.getTime() - DHAKA_OFFSET_MS);
}

function addBucket(
	start: Date,
	granularity: TrendGranularity,
	steps: number,
): Date {
	const shifted = dhakaShifted(start);
	if (granularity === 'hour')
		shifted.setUTCHours(shifted.getUTCHours() + steps);
	else if (granularity === 'day')
		shifted.setUTCDate(shifted.getUTCDate() + steps);
	else if (granularity === 'week')
		shifted.setUTCDate(shifted.getUTCDate() + 7 * steps);
	else if (granularity === 'month')
		shifted.setUTCMonth(shifted.getUTCMonth() + steps);
	else shifted.setUTCFullYear(shifted.getUTCFullYear() + steps);
	return new Date(shifted.getTime() - DHAKA_OFFSET_MS);
}

function bucketLabel(start: Date, granularity: TrendGranularity): string {
	const shifted = dhakaShifted(start);
	const pad = (value: number) => String(value).padStart(2, '0');
	const year = shifted.getUTCFullYear();
	const month = pad(shifted.getUTCMonth() + 1);
	const day = pad(shifted.getUTCDate());
	if (granularity === 'hour')
		return `${year}-${month}-${day}T${pad(shifted.getUTCHours())}:00`;
	if (granularity === 'day' || granularity === 'week')
		return `${year}-${month}-${day}`;
	if (granularity === 'month') return `${year}-${month}`;
	return `${year}`;
}

export function trendGranularityForPeriod(
	period: string | undefined,
	earliest: Date | null,
	now: Date,
): TrendGranularity {
	switch (period) {
		case 'today':
			return 'hour';
		case '7d':
		case '30d':
			return 'day';
		case '90d':
			return 'week';
		case '1y':
		case 'year':
			return 'month';
		default: {
			// All time: monthly, unless the span would bury the chart.
			if (!earliest) return 'month';
			const months =
				(now.getTime() - earliest.getTime()) /
				(30.44 * 24 * 60 * 60 * 1000);
			return months > 60 ? 'year' : 'month';
		}
	}
}

/**
 * Zero-filled Dhaka buckets covering [windowStart, now]. Dates before
 * the window are ignored, so the buckets always sum to the number of
 * in-window dates handed in.
 */
export function buildTrend(
	dates: Date[],
	options: {
		granularity: TrendGranularity;
		windowStart: Date;
		now: Date;
	},
): TrendBucket[] {
	const { granularity, windowStart, now } = options;
	const firstStart = truncateDhaka(windowStart, granularity);
	const buckets: TrendBucket[] = [];
	const indexByStart = new Map<number, number>();
	for (
		let start = firstStart;
		start.getTime() <= now.getTime();
		start = addBucket(start, granularity, 1)
	) {
		const end = addBucket(start, granularity, 1);
		indexByStart.set(start.getTime(), buckets.length);
		buckets.push({
			period: bucketLabel(start, granularity),
			bucketStart: start.toISOString(),
			count: 0,
			partial:
				windowStart.getTime() > start.getTime() ||
				now.getTime() < end.getTime(),
		});
		if (buckets.length > 400) break; // hard safety bound
	}
	for (const date of dates) {
		if (
			date.getTime() < windowStart.getTime() ||
			date.getTime() > now.getTime()
		)
			continue;
		// Week buckets are anchored at the window's first Dhaka day.
		let start: Date;
		if (granularity === 'week') {
			const dayStart = truncateDhaka(date, 'day').getTime();
			const anchor = firstStart.getTime();
			const weeks = Math.floor(
				(dayStart - anchor) / (7 * 24 * 60 * 60 * 1000),
			);
			start = addBucket(firstStart, 'week', weeks);
		} else {
			start = truncateDhaka(date, granularity);
		}
		const index = indexByStart.get(start.getTime());
		if (index !== undefined) buckets[index].count += 1;
	}
	return buckets;
}

/** Monthly zero-filled trend for the last `months` Dhaka months. */
export function monthlyTrend(
	dates: Date[],
	months: number,
	now: Date,
): TrendBucket[] {
	const currentMonthStart = truncateDhaka(now, 'month');
	const windowStart = addBucket(currentMonthStart, 'month', -(months - 1));
	return buildTrend(dates, { granularity: 'month', windowStart, now });
}

/* ------------------------------------------------------------------ */
/* Full metrics object                                                 */
/* ------------------------------------------------------------------ */

export interface ReportMetrics {
	totalReports: number;
	publishedReports: number;
	resolvedReports: number;
	verifiedReports: number;
	/** Published in the last 90 days (frontend field name). */
	recentReports: number;
	recentReports90: number;
	/** 0–1, reports with any evidence / totalReports. */
	evidenceRate: number;
	/** 0–1, distinct reports with a published response / totalReports. */
	responseRate: number;
	byCategory: Array<{ category: string; count: number }>;
	byStatus: Array<{ status: string; count: number }>;
	byVerification: Array<{ level: string; count: number }>;
	/** Total mentioned money (requested+paid+unknown) — see `money` for the split. */
	reportedAmount: number;
	money: MoneySummary;
	evidence: {
		reportsWithEvidence: number;
		reportsWithPublicEvidence: number;
		reportsWithVerifiedEvidence: number;
		rate: number;
		publicRate: number;
	};
	responses: {
		count: number;
		reportsAnswered: number;
		verifiedCount: number;
		rate: number;
		latestAt: string | null;
	};
	firstPublishedAt: string | null;
	lastPublishedAt: string | null;
	lastUpdatedAt: string | null;
	/** Last 12 Dhaka months, zero-filled. */
	trend: TrendBucket[];
	trendGranularity: 'month';
}

export interface EvidenceSets {
	any: Set<string>;
	public: Set<string>;
	verified: Set<string>;
}

export const EMPTY_EVIDENCE_SETS: EvidenceSets = {
	any: new Set(),
	public: new Set(),
	verified: new Set(),
};

export function computeReportMetrics(
	rows: MetricReportRow[],
	options: {
		now?: Date;
		evidence?: EvidenceSets;
		responses?: MetricResponseRow[];
		trendMonths?: number;
	} = {},
): ReportMetrics {
	const now = options.now ?? new Date();
	const evidence = options.evidence ?? EMPTY_EVIDENCE_SETS;
	const responses = options.responses ?? [];
	const total = rows.length;
	const rate = (value: number) => (total > 0 ? value / total : 0);

	const publishedDates = rows
		.map((row) => toDate(row.publishedAt))
		.filter((date): date is Date => date !== null)
		.sort((a, b) => a.getTime() - b.getTime());
	const ninetyDaysAgo = now.getTime() - 90 * 24 * 60 * 60 * 1000;
	const recent90 = publishedDates.filter(
		(date) => date.getTime() >= ninetyDaysAgo,
	).length;

	const ids = new Set(rows.map((row) => String(row._id)));
	const inScopeResponses = responses.filter((response) =>
		ids.has(String(response.reportId)),
	);
	const answered = new Set(
		inScopeResponses.map((response) => String(response.reportId)),
	);
	const latestResponse = inScopeResponses
		.map((response) => toDate(response.respondedAt))
		.filter((date): date is Date => date !== null)
		.sort((a, b) => b.getTime() - a.getTime())[0];

	const withEvidence = rows.filter((row) =>
		evidence.any.has(String(row._id)),
	).length;
	const withPublicEvidence = rows.filter((row) =>
		evidence.public.has(String(row._id)),
	).length;
	const withVerifiedEvidence = rows.filter((row) =>
		evidence.verified.has(String(row._id)),
	).length;

	const money = summariseMoney(rows);
	const lastPublishedAt =
		publishedDates.length > 0
			? publishedDates[publishedDates.length - 1].toISOString()
			: null;

	return {
		totalReports: total,
		publishedReports: rows.filter((row) => row.status === 'published')
			.length,
		resolvedReports: rows.filter((row) => row.status === 'resolved').length,
		verifiedReports: rows.filter(
			(row) =>
				row.verificationLevel && row.verificationLevel !== 'unverified',
		).length,
		recentReports: recent90,
		recentReports90: recent90,
		evidenceRate: rate(withEvidence),
		responseRate: rate(answered.size),
		byCategory: countBy(rows, (row) => row.category).map((row) => ({
			category: row.key,
			count: row.count,
		})),
		byStatus: countBy(rows, (row) => row.status).map((row) => ({
			status: row.key,
			count: row.count,
		})),
		byVerification: countBy(rows, (row) => row.verificationLevel).map(
			(row) => ({ level: row.key, count: row.count }),
		),
		reportedAmount: money.total,
		money,
		evidence: {
			reportsWithEvidence: withEvidence,
			reportsWithPublicEvidence: withPublicEvidence,
			reportsWithVerifiedEvidence: withVerifiedEvidence,
			rate: rate(withEvidence),
			publicRate: rate(withPublicEvidence),
		},
		responses: {
			count: inScopeResponses.length,
			reportsAnswered: answered.size,
			verifiedCount: inScopeResponses.filter((r) => r.verified === true)
				.length,
			rate: rate(answered.size),
			latestAt: latestResponse ? latestResponse.toISOString() : null,
		},
		firstPublishedAt:
			publishedDates.length > 0 ? publishedDates[0].toISOString() : null,
		lastPublishedAt,
		lastUpdatedAt: lastPublishedAt,
		trend: monthlyTrend(publishedDates, options.trendMonths ?? 12, now),
		trendGranularity: 'month',
	};
}

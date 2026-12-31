import Report from '@/modules/reports/report.model';
import Institution from '@/modules/institutions/institution.model';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';

/**
 * Statistics overview.
 *
 * Public callers only ever see aggregates over PUBLISHED reports, and never
 * accused persons' names. `?scope=all` (which includes unpublished reports)
 * and the byAccused breakdown are Admin-only; Moderators and the public
 * get published aggregates with an empty byAccused list.
 */
export interface StatisticsQuery {
	scope?: string;
	period?: string;
}

const PERIODS = ['today', '7d', '30d', '90d', '1y', 'year'];

/** Validate a period param and return its start date (undefined = all time). */
function periodStart(period: string | undefined): Date | undefined {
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
	const now = new Date();
	if (period === 'today') {
		// Bangladesh calendar day (UTC+6, no DST).
		const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
		dhaka.setUTCHours(0, 0, 0, 0);
		return new Date(dhaka.getTime() - 6 * 60 * 60 * 1000);
	}
	if (period === '7d') return new Date(now.setDate(now.getDate() - 7));
	if (period === '30d') return new Date(now.setDate(now.getDate() - 30));
	if (period === '90d') return new Date(now.setDate(now.getDate() - 90));
	return new Date(now.setFullYear(now.getFullYear() - 1));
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
	const startDate = periodStart(period);

	const baseQuery: Record<string, unknown> = includeAll
		? {}
		: { status: 'published' };
	if (startDate) baseQuery[dateField] = { $gte: startDate };

	const sixMonthsAgo = new Date();
	sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

	const [
		totalReports,
		totalInstitutions,
		evidenceCountRows,
		amountAggregation,
		byCategory,
		byVerification,
		byArea,
		byInstitution,
		byAccused,
		byService,
		trend,
	] = await Promise.all([
		Report.countDocuments(baseQuery),
		Institution.countDocuments({ status: { $ne: 'archived' } }),
		Report.aggregate([
			{ $match: baseQuery },
			{
				$lookup: {
					from: 'evidences',
					localField: '_id',
					foreignField: 'reportId',
					as: 'evidenceRows',
					pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }],
				},
			},
			{ $match: { 'evidenceRows.0': { $exists: true } } },
			{ $count: 'count' },
		]),
		Report.aggregate([
			{ $match: baseQuery },
			{ $match: { moneyAmount: { $exists: true, $ne: null, $gt: 0 } } },
			{ $group: { _id: null, total: { $sum: '$moneyAmount' } } },
		]),
		Report.aggregate([
			{ $match: baseQuery },
			{ $group: { _id: '$category', count: { $sum: 1 } } },
			{ $project: { _id: 0, category: '$_id', count: 1 } },
			{ $sort: { count: -1 } },
		]),
		Report.aggregate([
			{ $match: baseQuery },
			{ $group: { _id: '$verificationLevel', count: { $sum: 1 } } },
			{ $project: { _id: 0, level: '$_id', count: 1 } },
			{ $sort: { count: -1 } },
		]),
		// Area totals with the genuinely most frequent category per area.
		Report.aggregate([
			{ $match: baseQuery },
			{
				$group: {
					_id: { area: '$area', category: '$category' },
					count: { $sum: 1 },
				},
			},
			{ $sort: { count: -1 } },
			{
				$group: {
					_id: '$_id.area',
					count: { $sum: '$count' },
					topCategory: { $first: '$_id.category' },
				},
			},
			{
				$project: {
					_id: 0,
					area: '$_id',
					count: 1,
					topCategory: 1,
				},
			},
			{ $sort: { count: -1 } },
			{ $limit: 50 },
		]),
		Report.aggregate([
			{
				$match: {
					...baseQuery,
					institutionName: { $exists: true, $ne: '' },
				},
			},
			{
				$group: {
					_id: '$institutionName',
					count: { $sum: 1 },
					totalAmount: { $sum: { $ifNull: ['$moneyAmount', 0] } },
				},
			},
			{
				$project: {
					_id: 0,
					name: '$_id',
					count: 1,
					totalAmount: 1,
				},
			},
			{ $sort: { count: -1 } },
			{ $limit: 10 },
		]),
		// Accused persons are Admin-only information, even for published
		// reports; everyone else gets an empty list.
		isAdmin
			? Report.aggregate([
					{
						$match: {
							...baseQuery,
							$or: [
								{
									accusedName: {
										$exists: true,
										$nin: [null, ''],
									},
								},
								{
									accusedDesignation: {
										$exists: true,
										$nin: [null, ''],
									},
								},
							],
						},
					},
					{
						$group: {
							_id: {
								name: {
									$ifNull: ['$accusedName', 'নাম অনুল্লিখিত'],
								},
								designation: {
									$ifNull: [
										'$accusedDesignation',
										'পদবী অনুল্লিখিত',
									],
								},
								institution: '$institutionName',
							},
							count: { $sum: 1 },
							totalAmount: {
								$sum: { $ifNull: ['$moneyAmount', 0] },
							},
							category: { $first: '$category' },
						},
					},
					{
						$project: {
							_id: 0,
							name: '$_id.name',
							designation: '$_id.designation',
							institution: '$_id.institution',
							count: 1,
							totalAmount: 1,
							category: 1,
						},
					},
					{ $sort: { count: -1 } },
					{ $limit: 10 },
				])
			: Promise.resolve([]),
		Report.aggregate([
			{
				$match: {
					...baseQuery,
					serviceName: { $exists: true, $nin: [null, ''] },
				},
			},
			{
				$group: {
					_id: '$serviceName',
					count: { $sum: 1 },
					totalAmount: { $sum: { $ifNull: ['$moneyAmount', 0] } },
				},
			},
			{
				$project: {
					_id: 0,
					service: '$_id',
					count: 1,
					totalAmount: 1,
				},
			},
			{ $sort: { count: -1 } },
			{ $limit: 10 },
		]),
		Report.aggregate([
			{
				$match: {
					...(includeAll ? {} : { status: 'published' }),
					[dateField]: { $gte: sixMonthsAgo },
				},
			},
			{
				$group: {
					_id: {
						year: { $year: `$${dateField}` },
						month: { $month: `$${dateField}` },
					},
					count: { $sum: 1 },
				},
			},
			{
				$project: {
					_id: 0,
					period: {
						$concat: [
							{ $toString: '$_id.year' },
							'-',
							{
								$cond: {
									if: { $lt: ['$_id.month', 10] },
									then: {
										$concat: [
											'0',
											{ $toString: '$_id.month' },
										],
									},
									else: { $toString: '$_id.month' },
								},
							},
						],
					},
					count: 1,
				},
			},
			{ $sort: { period: 1 } },
		]),
	]);

	const evidenceAttachedReports =
		(evidenceCountRows[0]?.count as number | undefined) ?? 0;

	const statistics = {
		totals: {
			reports: totalReports,
			institutions: totalInstitutions,
			evidenceAttachedReports,
			reportedAmountBdt: amountAggregation[0]?.total || 0,
		},
		byCategory,
		byVerification,
		byArea,
		byInstitution,
		byAccused,
		byService,
		trend,
		generatedAt: new Date().toISOString(),
		period: period || 'all',
		scope: includeAll ? 'all' : 'published',
	};

	return { data: statistics, message: 'পরিসংখ্যান সফলভাবে পাওয়া গেছে' };
}

export interface AreaStatistics {
	area: string;
	total: number;
	byStatus: Record<string, number>;
	byCategory: Record<string, number>;
}

/**
 * GET /statistics/areas — public map aggregation.
 *
 * Counts ALL published reports grouped by their `area` (union/area name
 * as stored on the report), server-side via aggregation, so the map is
 * not capped at the latest 100 reports the way client-side counting
 * over the public list was. Only `status: 'published'` reports count —
 * the same public scope as GET /statistics without `?scope=all`.
 * Areas with a blank stored value are grouped under 'অজানা'.
 * Optional ?period=today|7d|30d|90d|1y|year windows on publishedAt
 * (same vocabulary as GET /statistics); omitted means all time.
 *
 * Response data:
 * {
 *   total: number,               // grand total of published reports
 *   areas: [{                    // sorted by total desc, then area asc
 *     area: string,
 *     total: number,
 *     byStatus: { published: number },
 *     byCategory: { [category: string]: number },
 *   }],
 *   period: string,              // 'all' or the requested period
 *   generatedAt: string,         // ISO timestamp
 * }
 */
export async function getAreaStatistics(
	period?: string,
): Promise<ServiceResult> {
	const startDate = periodStart(period);
	const match: Record<string, unknown> = { status: 'published' };
	if (startDate) match.publishedAt = { $gte: startDate };
	const [categoryRows, total] = await Promise.all([
		Report.aggregate<{
			_id: { area: string; category: string };
			count: number;
		}>([
			{ $match: match },
			{
				$group: {
					_id: {
						area: { $trim: { input: { $ifNull: ['$area', ''] } } },
						category: '$category',
					},
					count: { $sum: 1 },
				},
			},
		]),
		Report.countDocuments(match),
	]);

	const byArea = new Map<string, AreaStatistics>();
	for (const row of categoryRows) {
		const area = row._id.area || 'অজানা';
		let entry = byArea.get(area);
		if (!entry) {
			entry = {
				area,
				total: 0,
				byStatus: { published: 0 },
				byCategory: {},
			};
			byArea.set(area, entry);
		}
		entry.total += row.count;
		entry.byStatus.published += row.count;
		entry.byCategory[row._id.category] =
			(entry.byCategory[row._id.category] ?? 0) + row.count;
	}

	const areas = [...byArea.values()].sort(
		(a, b) => b.total - a.total || a.area.localeCompare(b.area),
	);

	return {
		data: {
			total,
			areas,
			period: period || 'all',
			generatedAt: new Date().toISOString(),
		},
		message: 'এলাকাভিত্তিক পরিসংখ্যান সফলভাবে পাওয়া গেছে',
	};
}

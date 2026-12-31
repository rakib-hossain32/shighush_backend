import { Request, Response, NextFunction } from 'express';
import Report from '@/models/report.model';
import Institution from '@/models/institution.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { stringQueryParam } from '@/utils/pagination';

/**
 * Statistics overview.
 *
 * Public callers only ever see aggregates over PUBLISHED reports, and never
 * accused persons' names. `?scope=all` (which includes unpublished reports)
 * and the byAccused breakdown are Admin-only; Moderators and the public
 * get published aggregates with an empty byAccused list.
 */
export const getStatistics = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const user = (req as AuthRequest).user;
		const isAdmin = user?.role === 'Admin';
		const scope = stringQueryParam(req, 'scope', 20);
		const period = stringQueryParam(req, 'period', 10);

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
		// Frontend periods are today|7d|30d|year; 90d|1y kept for API callers.
		if (
			period !== undefined &&
			!['today', '7d', '30d', '90d', '1y', 'year'].includes(period)
		) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'অবৈধ period মান।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}

		const includeAll = scope === 'all' && isAdmin;
		const dateField = includeAll ? 'createdAt' : 'publishedAt';

		let startDate: Date | undefined;
		if (period) {
			const now = new Date();
			if (period === 'today') {
				// Bangladesh calendar day (UTC+6, no DST).
				const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
				dhaka.setUTCHours(0, 0, 0, 0);
				startDate = new Date(dhaka.getTime() - 6 * 60 * 60 * 1000);
			} else if (period === '7d')
				startDate = new Date(now.setDate(now.getDate() - 7));
			else if (period === '30d')
				startDate = new Date(now.setDate(now.getDate() - 30));
			else if (period === '90d')
				startDate = new Date(now.setDate(now.getDate() - 90));
			else startDate = new Date(now.setFullYear(now.getFullYear() - 1));
		}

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
									{ accusedName: { $exists: true, $nin: [null, ''] } },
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
									name: { $ifNull: ['$accusedName', 'নাম অনুল্লিখিত'] },
									designation: {
										$ifNull: ['$accusedDesignation', 'পদবী অনুল্লিখিত'],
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
											$concat: ['0', { $toString: '$_id.month' }],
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

		res.status(Constants.HTTP_STATUS.OK).json({
			success: true,
			data: statistics,
			message: 'পরিসংখ্যান সফলভাবে পাওয়া গেছে',
		});
	} catch (error) {
		next(error);
	}
};

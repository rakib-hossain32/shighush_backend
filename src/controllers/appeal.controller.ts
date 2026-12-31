import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Types, type PipelineStage } from 'mongoose';
import Appeal from '@/models/appeal.model';
import Report from '@/models/report.model';
import { writeAuditLog } from '@/services/audit.service';
import { caseIdLookupValues } from '@/utils/caseId';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import {
	REPORT_ACTIONS,
	normaliseAppealReason,
	normaliseAppealStatus,
	type AppealReason,
	type AppealStatus,
	type ReportAction,
} from '@/domain/enums';
import {
	escapeRegExp,
	paginationMeta,
	parsePagination,
	stringQueryParam,
} from '@/utils/pagination';
import { applyReportAction } from '@/services/reportAction.service';
import {
	notifyAdminNewAppealOrFlag,
	notifyAppealDecision,
} from '@/services/mail.service';

/**
 * Canonical appeal contract (frontend must match exactly):
 *  reason: incorrect_info | privacy_risk | institution_response | other
 *  status: received | in_review | upheld | rejected
 * Legacy backend values (privacy_violation, institutional_response,
 * resolved) are accepted on input and normalised; never stored/returned.
 */

const createAppealSchema = z
	.object({
		caseId: z.string().trim().min(1).max(40),
		reason: z.string().transform((v, ctx) => {
			const normalised = normaliseAppealReason(v);
			if (!normalised) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'আপিলের কারণ বেছে নিন' });
				return z.NEVER;
			}
			return normalised;
		}),
		description: z.string().trim().min(20).max(3000).optional(),
		detail: z.string().trim().min(20).max(3000).optional(),
		contactEmail: z
			.string()
			.trim()
			.toLowerCase()
			.email('সঠিক ইমেইল দিন')
			.max(254)
			.optional()
			.or(z.literal('').transform(() => undefined)),
	})
	.strict()
	.refine((v) => Boolean(v.description || v.detail), {
		message: 'আপিলের বিবরণ লিখুন',
		path: ['description'],
	});

function validationError(error: z.ZodError): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.BAD_REQUEST,
		'দেওয়া তথ্য সঠিক নয়।',
		error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })),
		true,
		'VALIDATION_ERROR',
	);
}

function notFound(): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.NOT_FOUND,
		'আপিল পাওয়া যায়নি।',
		true,
		true,
		'NOT_FOUND',
	);
}

interface AppealLike {
	_id: unknown;
	reportId: unknown;
	caseId?: string;
	reason: string;
	description?: string;
	contactEmail?: string;
	status: string;
	resolution?: string;
	reportAction?: string;
	createdAt?: Date;
	resolvedAt?: Date;
	reportDoc?: {
		_id?: unknown;
		caseId?: string;
		title?: string;
		category?: string;
		institutionName?: string;
	};
}

function transformAppeal(appeal: AppealLike) {
	const report =
		appeal.reportDoc ??
		(appeal.reportId &&
		typeof appeal.reportId === 'object' &&
		'caseId' in (appeal.reportId as Record<string, unknown>)
			? (appeal.reportId as AppealLike['reportDoc'])
			: undefined);
	return {
		id: String(appeal._id),
		reportId: report?._id ? String(report._id) : String(appeal.reportId ?? ''),
		caseId: appeal.caseId || report?.caseId || '',
		reportSlug: report?.caseId,
		reportTitle: report?.title,
		reportCategory: report?.category,
		institutionName: report?.institutionName,
		reason: normaliseAppealReason(appeal.reason) ?? 'other',
		detail: appeal.description || '',
		description: appeal.description || '',
		contactEmail: appeal.contactEmail,
		status: normaliseAppealStatus(appeal.status) ?? 'received',
		resolution: appeal.resolution,
		reportAction: appeal.reportAction,
		receivedAt: appeal.createdAt instanceof Date ? appeal.createdAt.toISOString() : appeal.createdAt,
		resolvedAt: appeal.resolvedAt instanceof Date ? appeal.resolvedAt.toISOString() : appeal.resolvedAt,
	};
}

/** Create appeal (PUBLIC, rate-limited at the route). */
export const createAppeal = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const result = createAppealSchema.safeParse(req.body);
		if (!result.success) throw validationError(result.error);
		const { caseId, reason, contactEmail } = result.data;
		const description = (result.data.description ||
			result.data.detail) as string;

		const report = await Report.findOne({
			caseId: { $in: caseIdLookupValues(caseId) },
		}).select('_id status caseId');
		// Same response for missing and unpublished reports: sequential
		// case IDs must not be usable to probe for unpublished reports.
		if (!report || report.status !== 'published') {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'এই Case ID দিয়ে প্রকাশিত কোনো নথি পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		const activeAppeal = await Appeal.findOne({
			reportId: report._id,
			status: { $in: ['received', 'in_review'] },
		}).select('_id');
		if (activeAppeal) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'এই নথির জন্য ইতিমধ্যে একটি আপিল পর্যালোচনাধীন আছে।',
				true,
				true,
				'DUPLICATE_APPEAL',
			);
		}

		let appeal;
		try {
			appeal = await Appeal.create({
				reportId: report._id,
				caseId: report.caseId,
				reason,
				description,
				contactEmail,
				status: 'received',
			});
		} catch (err) {
			if ((err as { code?: number }).code === 11000) {
				throw new ApiError(
					Constants.HTTP_STATUS.CONFLICT,
					'এই নথির জন্য ইতিমধ্যে একটি আপিল পর্যালোচনাধীন আছে।',
					true,
					true,
					'DUPLICATE_APPEAL',
				);
			}
			throw err;
		}

		const notification = await notifyAdminNewAppealOrFlag({
			kind: 'appeal',
			caseId: report.caseId,
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: {
				id: appeal._id.toString(),
				caseId: appeal.caseId,
				reason: appeal.reason,
				status: appeal.status,
				notification: notification.status,
			},
			message: 'আপিল জমা হয়েছে। রিভিউ করার পর জানানো হবে।',
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Assignment scope: Admin sees/handles all appeals; a Moderator only
 * appeals on reports assigned to them or unassigned.
 */
async function assertAppealScope(
	reportId: unknown,
	user: { id: string; role: string },
): Promise<void> {
	if (user.role === 'Admin') return;
	const report = await Report.findById(reportId as string)
		.select('assignedTo')
		.lean();
	if (
		report?.assignedTo &&
		report.assignedTo.toString() !== user.id
	) {
		throw notFound();
	}
}

/** List appeals (staff: appeal:handle, assignment-scoped for Moderators). */
export const listAppeals = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user!;
		const { page, limit, skip } = parsePagination(req);
		const filters: Record<string, unknown> = {};

		const status = normaliseAppealStatus(stringQueryParam(req, 'status', 30));
		if (status) {
			filters.status =
				status === 'upheld' ? { $in: ['upheld', 'resolved'] } : status;
		}
		const reason = normaliseAppealReason(stringQueryParam(req, 'reason', 40));
		if (reason) {
			const legacy: Partial<Record<AppealReason, string>> = {
				privacy_risk: 'privacy_violation',
				institution_response: 'institutional_response',
			};
			filters.reason = legacy[reason]
				? { $in: [reason, legacy[reason]] }
				: reason;
		}
		const search = stringQueryParam(req, 'search', 120);
		if (search) {
			const term = escapeRegExp(search);
			filters.$or = [
				{ caseId: { $regex: term, $options: 'i' } },
				{ description: { $regex: term, $options: 'i' } },
				{ contactEmail: { $regex: term, $options: 'i' } },
			];
		}

		const pipeline: PipelineStage[] = [
			{ $match: filters },
			{
				$lookup: {
					from: 'reports',
					localField: 'reportId',
					foreignField: '_id',
					as: 'reportDoc',
					pipeline: [
						{
							$project: {
								caseId: 1,
								title: 1,
								category: 1,
								institutionName: 1,
								assignedTo: 1,
							},
						},
					],
				},
			},
			{
				$unwind: {
					path: '$reportDoc',
					preserveNullAndEmptyArrays: true,
				},
			},
		];
		if (user.role === 'Moderator') {
			pipeline.push({
				$match: {
					$or: [
						{ 'reportDoc.assignedTo': new Types.ObjectId(user.id) },
						{ 'reportDoc.assignedTo': null },
						{ 'reportDoc.assignedTo': { $exists: false } },
						{ reportDoc: { $exists: false } },
					],
				},
			});
		}
		pipeline.push({
			$facet: {
				data: [
					{ $sort: { createdAt: -1 } },
					{ $skip: skip },
					{ $limit: limit },
				],
				total: [{ $count: 'count' }],
			},
		});

		const [result] = await Appeal.aggregate(pipeline);
		const appeals = (result?.data ?? []) as AppealLike[];
		const total = (result?.total?.[0]?.count as number | undefined) ?? 0;

		res.json({
			success: true,
			data: appeals.map(transformAppeal),
			meta: paginationMeta(page, limit, total),
		});
	} catch (err) {
		next(err);
	}
};

/** Get appeal by ID (staff, assignment-scoped). */
export const getAppealById = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user!;
		const { id } = req.params;
		if (!Types.ObjectId.isValid(String(id))) throw notFound();
		const appeal = await Appeal.findById(id)
			.populate('reportId', 'caseId title category institutionName status')
			.lean();
		if (!appeal) throw notFound();
		await assertAppealScope(
			(appeal.reportId as { _id?: unknown })?._id ?? appeal.reportId,
			user,
		);
		res.json({
			success: true,
			data: transformAppeal(appeal as unknown as AppealLike),
		});
	} catch (err) {
		next(err);
	}
};

const updateAppealSchema = z
	.object({
		status: z.string().transform((v, ctx) => {
			const normalised = normaliseAppealStatus(v);
			if (!normalised || normalised === 'received') {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'সিদ্ধান্ত বেছে নিন',
				});
				return z.NEVER;
			}
			return normalised;
		}),
		resolution: z.string().trim().max(2000).optional(),
		reportAction: z.enum(REPORT_ACTIONS).optional(),
	})
	.strict();

function defaultReportAction(
	reason: AppealReason,
	status: AppealStatus,
): ReportAction {
	if (status !== 'upheld') return 'none';
	return reason === 'institution_response' ? 'none' : 'remove';
}

/** Decide appeal (staff, assignment-scoped). Final states are terminal. */
export const updateAppealStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user!;
		const { id } = req.params;
		if (!Types.ObjectId.isValid(String(id))) throw notFound();
		const parsed = updateAppealSchema.safeParse(req.body);
		if (!parsed.success) throw validationError(parsed.error);
		const { status, resolution } = parsed.data;

		if (
			(status === 'upheld' || status === 'rejected') &&
			!resolution?.trim()
		) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'সিদ্ধান্তের বিবরণ লিখুন।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		if (parsed.data.reportAction && status !== 'upheld') {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'reportAction শুধু আপিল গৃহীত (upheld) হলেই দেওয়া যাবে।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}

		const appeal = await Appeal.findById(id);
		if (!appeal) throw notFound();
		await assertAppealScope(appeal.reportId, user);

		const currentStatus = normaliseAppealStatus(appeal.status) ?? 'received';
		if (currentStatus === 'upheld' || currentStatus === 'rejected') {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'এই আপিলের সিদ্ধান্ত হয়ে গেছে। আবার বদলানো যাবে না।',
				true,
				true,
				'APPEAL_ALREADY_DECIDED',
			);
		}
		appeal.reason = normaliseAppealReason(appeal.reason) ?? 'other';

		const reportAction =
			parsed.data.reportAction ??
			defaultReportAction(appeal.reason, status);

		// Apply the report effect first so a failure cannot leave a
		// decided appeal whose report was never changed.
		const reportEffect =
			status === 'upheld'
				? await applyReportAction({
						reportId: appeal.reportId,
						action: reportAction,
						actorId: user.id,
						source: 'appeal',
					})
				: null;

		appeal.status = status;
		if (status === 'upheld' || status === 'rejected') {
			appeal.resolution = resolution;
			appeal.reportAction = reportAction;
			appeal.resolvedBy = new Types.ObjectId(user.id);
			appeal.resolvedAt = new Date();
		}
		await appeal.save();

		await writeAuditLog({
			userId: user.id,
			action: 'appeal:status_change',
			targetType: 'appeal',
			targetId: appeal._id.toString(),
			details: { status, reportAction, reportEffect },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		const notification =
			status === 'upheld' || status === 'rejected'
				? await notifyAppealDecision({
						caseId: appeal.caseId,
						contactEmail: appeal.contactEmail,
						status,
						resolution,
					})
				: { status: 'skipped_no_recipient' as const };

		res.json({
			success: true,
			data: {
				...transformAppeal(appeal.toObject() as unknown as AppealLike),
				reportEffect,
				notification: notification.status,
			},
		});
	} catch (err) {
		next(err);
	}
};

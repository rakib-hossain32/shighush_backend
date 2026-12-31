import { z } from 'zod';
import { Types, type PipelineStage } from 'mongoose';
import Flag from '@/modules/flags/flag.model';
import Report from '@/modules/reports/report.model';
import { writeAuditLog } from '@/modules/admin/audit.service';
import { caseIdLookupValues } from '@/shared/lib/caseId';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import {
	REPORT_ACTIONS,
	normaliseFlagReason,
	normaliseFlagStatus,
	type FlagReason,
	type FlagStatus,
	type ReportAction,
} from '@/shared/domain/enums';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';
import { applyReportAction } from '@/modules/reports/reportAction.service';
import { can } from '@/modules/auth/auth.middleware';
import { notifyAdminNewAppealOrFlag } from '@/modules/notifications/mail.service';

/**
 * Canonical flag contract (frontend must match exactly):
 *  reason: privacy_leak | misinformation | threat | harassment | copyright | other
 *  status: open | reviewed | actioned | dismissed
 * Legacy backend reasons (pii_present, false_info, spam, duplicate,
 * inappropriate) are accepted on input and normalised; never stored/returned.
 * Public submit accepts reportSlug (caseId) OR reportId.
 */

/** List query (page/limit + status/reason/search filters). */
export interface ListQuery {
	page: number;
	limit: number;
	skip: number;
	/** One or many: ?status=open&status=reviewed or ?status=open,reviewed */
	status: string[];
	reason: string[];
	search?: string;
}

const createFlagSchema = z
	.object({
		reportId: z.string().trim().max(40).optional(),
		reportSlug: z.string().trim().max(40).optional(),
		caseId: z.string().trim().max(40).optional(),
		reason: z.string().transform((v, ctx) => {
			const normalised = normaliseFlagReason(v);
			if (!normalised) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'ফ্ল্যাগের কারণ বেছে নিন',
				});
				return z.NEVER;
			}
			return normalised;
		}),
		details: z.string().trim().max(1000).optional(),
		detail: z.string().trim().max(1000).optional(),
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
	.refine((v) => Boolean(v.reportId || v.reportSlug || v.caseId), {
		message: 'নথি নির্দিষ্ট করুন',
		path: ['reportSlug'],
	});

function validationError(error: z.ZodError): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.BAD_REQUEST,
		'দেওয়া তথ্য সঠিক নয়।',
		error.errors.map((e) => ({
			field: e.path.join('.'),
			message: e.message,
		})),
		true,
		'VALIDATION_ERROR',
	);
}

function notFound(): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.NOT_FOUND,
		'ফ্ল্যাগ পাওয়া যায়নি।',
		true,
		true,
		'NOT_FOUND',
	);
}

interface FlagLike {
	_id: unknown;
	reportId: unknown;
	caseId?: string;
	reason: string;
	details?: string;
	contactEmail?: string;
	status: string;
	reportAction?: string;
	reviewNotes?: string;
	createdAt?: Date;
	reportDoc?: {
		_id?: unknown;
		caseId?: string;
		title?: string;
		category?: string;
		institutionName?: string;
		status?: string;
	};
}

/**
 * Suggestion only — shown to staff so the consequence is visible
 * before they choose. It is NEVER applied silently: an actioned flag
 * must carry an explicit reportAction (see updateFlagStatus).
 */
function suggestedReportAction(reason: FlagReason): ReportAction {
	return reason === 'privacy_leak' ? 'remove' : 'redact_review';
}

function transformFlag(flag: FlagLike, actorRole?: 'Admin' | 'Moderator') {
	const report =
		flag.reportDoc ??
		(flag.reportId &&
		typeof flag.reportId === 'object' &&
		'caseId' in (flag.reportId as Record<string, unknown>)
			? (flag.reportId as FlagLike['reportDoc'])
			: undefined);
	return {
		id: String(flag._id),
		reportId: report?._id
			? String(report._id)
			: String(flag.reportId ?? ''),
		reportSlug: report?.caseId || flag.caseId || '',
		caseId: report?.caseId || flag.caseId || '',
		reportTitle: report?.title || '',
		reportCategory: report?.category,
		institutionName: report?.institutionName,
		/** Current report status, so staff see the effect before deciding. */
		reportStatus: report?.status,
		suggestedReportAction: suggestedReportAction(
			normaliseFlagReason(flag.reason) ?? 'other',
		),
		/** Options THIS actor may choose (remove = Admin-only). */
		reportActionOptions:
			actorRole && !can(actorRole, 'report:remove')
				? REPORT_ACTIONS.filter((action) => action !== 'remove')
				: [...REPORT_ACTIONS],
		canRemoveReport: actorRole
			? can(actorRole, 'report:remove')
			: undefined,
		reason: normaliseFlagReason(flag.reason) ?? 'other',
		detail: flag.details || '',
		details: flag.details || '',
		contactEmail: flag.contactEmail,
		status: normaliseFlagStatus(flag.status) ?? 'open',
		reportAction: flag.reportAction,
		reviewNotes: flag.reviewNotes,
		raisedAt:
			flag.createdAt instanceof Date
				? flag.createdAt.toISOString()
				: flag.createdAt,
	};
}

/** Create flag (PUBLIC, rate-limited at the route; published reports only). */
export async function createFlag(body: unknown): Promise<ServiceResult> {
	const result = createFlagSchema.safeParse(body);
	if (!result.success) throw validationError(result.error);
	const { reason } = result.data;
	const details = result.data.details || result.data.detail;
	const slug = result.data.reportSlug || result.data.caseId;

	const report =
		result.data.reportId && Types.ObjectId.isValid(result.data.reportId)
			? await Report.findById(result.data.reportId).select(
					'_id caseId status',
				)
			: slug
				? await Report.findOne({
						caseId: { $in: caseIdLookupValues(slug) },
					}).select('_id caseId status')
				: null;
	// Same response for missing and unpublished: flags cannot be used to
	// probe for unpublished reports.
	if (!report || report.status !== 'published') {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'নথি পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}

	const openFlag = await Flag.findOne({
		reportId: report._id,
		reason,
		status: 'open',
	}).select('_id');
	if (openFlag) {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			'এই নথির জন্য একই কারণে একটি ফ্ল্যাগ ইতিমধ্যে পর্যালোচনাধীন আছে।',
			true,
			true,
			'DUPLICATE_FLAG',
		);
	}

	let flag;
	try {
		flag = await Flag.create({
			reportId: report._id,
			caseId: report.caseId,
			reason,
			details,
			contactEmail: result.data.contactEmail,
			status: 'open',
		});
	} catch (err) {
		if ((err as { code?: number }).code === 11000) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'এই নথির জন্য একই কারণে একটি ফ্ল্যাগ ইতিমধ্যে পর্যালোচনাধীন আছে।',
				true,
				true,
				'DUPLICATE_FLAG',
			);
		}
		throw err;
	}

	const notification = await notifyAdminNewAppealOrFlag({
		kind: 'flag',
		caseId: report.caseId,
	});

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			id: flag._id.toString(),
			reportSlug: report.caseId,
			reason: flag.reason,
			status: flag.status,
			notification: notification.status,
		},
		message: 'ফ্ল্যাগ জমা হয়েছে। মডারেটররা রিভিউ করবেন।',
	};
}

/**
 * Assignment scope: Admin sees/handles all flags; a Moderator only
 * flags on reports assigned to them or unassigned.
 */
async function assertFlagScope(
	reportId: unknown,
	user: { id: string; role: string },
): Promise<void> {
	if (user.role === 'Admin') return;
	const report = await Report.findById(reportId as string)
		.select('assignedTo')
		.lean();
	if (report?.assignedTo && report.assignedTo.toString() !== user.id) {
		throw notFound();
	}
}

/** List flags (staff: flag:handle, assignment-scoped for Moderators). */
export async function listFlags(
	actor: ActorContext,
	query: ListQuery,
): Promise<ServiceResult> {
	const user = actor.user!;
	const { page, limit, skip } = query;
	const filters: Record<string, unknown> = {};

	const statuses = [
		...new Set(
			query.status
				.map((value) => normaliseFlagStatus(value))
				.filter((value): value is FlagStatus => Boolean(value)),
		),
	];
	if (statuses.length > 0) filters.status = { $in: statuses };
	const reasons = [
		...new Set(
			query.reason
				.map((value) => normaliseFlagReason(value))
				.filter((value): value is FlagReason => Boolean(value)),
		),
	];
	if (reasons.length > 0) {
		const legacy: Partial<Record<FlagReason, string[]>> = {
			privacy_leak: ['pii_present'],
			misinformation: ['false_info'],
			other: ['spam', 'duplicate', 'inappropriate'],
		};
		const stored = reasons.flatMap((reason) => [
			reason,
			...(legacy[reason] ?? []),
		]);
		filters.reason = { $in: [...new Set(stored)] };
	}
	const search = query.search;
	if (search) {
		const term = escapeRegExp(search);
		filters.$or = [
			{ caseId: { $regex: term, $options: 'i' } },
			{ details: { $regex: term, $options: 'i' } },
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
							status: 1,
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

	const [result] = await Flag.aggregate(pipeline);
	const flags = (result?.data ?? []) as FlagLike[];
	const total = (result?.total?.[0]?.count as number | undefined) ?? 0;

	return {
		data: flags.map((flag) => transformFlag(flag, user.role)),
		meta: paginationMeta(page, limit, total),
	};
}

/** Get flag by ID (staff, assignment-scoped). */
export async function getFlagById(
	actor: ActorContext,
	id: string,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const flag = await Flag.findById(id)
		.populate('reportId', 'caseId title category institutionName status')
		.lean();
	if (!flag) throw notFound();
	await assertFlagScope(
		(flag.reportId as { _id?: unknown })?._id ?? flag.reportId,
		user,
	);
	return {
		data: transformFlag(flag as unknown as FlagLike, user.role),
	};
}

const updateFlagSchema = z
	.object({
		status: z.enum(['reviewed', 'actioned', 'dismissed']),
		reviewNotes: z.string().trim().max(2000).optional(),
		// Frontend decision forms call the same field `resolution`.
		resolution: z.string().trim().max(2000).optional(),
		reportAction: z.enum(REPORT_ACTIONS).optional(),
	})
	.strict();

/** Decide flag (staff, assignment-scoped). Final states are terminal. */
export async function updateFlagStatus(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const parsed = updateFlagSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const { status } = parsed.data;
	const reviewNotes = parsed.data.reviewNotes ?? parsed.data.resolution;

	if (parsed.data.reportAction && status !== 'actioned') {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'reportAction শুধু ফ্ল্যাগ কার্যকর (actioned) হলেই দেওয়া যাবে।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	if (status === 'actioned' && !parsed.data.reportAction) {
		// No silent default (parity with appeals): actioning a flag
		// used to remove/unpublish the report by reason alone.
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'ফ্ল্যাগ কার্যকর হলে নথির কী হবে তা বেছে নিন (reportAction: remove / redact_review / none)।',
			[
				{
					field: 'reportAction',
					message: 'নথির উপর প্রভাব স্পষ্টভাবে বেছে নিন',
				},
			],
			true,
			'REPORT_ACTION_REQUIRED',
		);
	}

	const flag = await Flag.findById(id);
	if (!flag) throw notFound();
	await assertFlagScope(flag.reportId, user);

	const currentStatus = normaliseFlagStatus(flag.status) ?? 'open';
	if (currentStatus === 'actioned' || currentStatus === 'dismissed') {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			'এই ফ্ল্যাগের সিদ্ধান্ত হয়ে গেছে। আবার বদলানো যাবে না।',
			true,
			true,
			'FLAG_ALREADY_DECIDED',
		);
	}
	flag.reason = normaliseFlagReason(flag.reason) ?? 'other';

	// Removal bypass guard: flag:handle is held by Moderators, but
	// removing a published report requires report:remove (Admin).
	if (
		status === 'actioned' &&
		parsed.data.reportAction === 'remove' &&
		!can(user.role, 'report:remove')
	) {
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'প্রকাশিত নথি সরানো (remove) শুধু অ্যাডমিন করতে পারবেন। মডারেটর হিসেবে redact_review বেছে নিন অথবা অ্যাডমিনকে জানান।',
			[
				{
					field: 'reportAction',
					message: 'remove-এর জন্য report:remove অনুমতি প্রয়োজন',
				},
			],
			true,
			'REPORT_REMOVE_FORBIDDEN',
		);
	}

	const reportAction: ReportAction =
		status === 'actioned'
			? (parsed.data.reportAction as ReportAction)
			: 'none';

	const reportEffect =
		status === 'actioned'
			? await applyReportAction({
					reportId: flag.reportId,
					action: reportAction,
					actorId: user.id,
					actorRole: user.role,
					source: 'flag',
				})
			: null;

	flag.status = status;
	flag.reviewedBy = new Types.ObjectId(user.id);
	// A later transition without a note must not wipe the earlier one.
	if (reviewNotes !== undefined) flag.reviewNotes = reviewNotes;
	if (status === 'actioned') flag.reportAction = reportAction;
	await flag.save();

	await writeAuditLog({
		userId: user.id,
		action: 'flag:status_change',
		targetType: 'flag',
		targetId: flag._id.toString(),
		details: {
			status,
			reason: flag.reason,
			caseId: flag.caseId,
			// Explicit staff choice, never a silent default.
			reportAction,
			reportActionExplicit: status === 'actioned',
			reportEffect,
			reviewNotes: flag.reviewNotes,
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: {
			...transformFlag(flag.toObject() as unknown as FlagLike, user.role),
			reportEffect,
		},
	};
}

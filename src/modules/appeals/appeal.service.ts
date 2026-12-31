import { z } from 'zod';
import { Types, type PipelineStage } from 'mongoose';
import Appeal from '@/modules/appeals/appeal.model';
import Report from '@/modules/reports/report.model';
import { writeAuditLog } from '@/modules/admin/audit.service';
import { caseIdLookupValues } from '@/shared/lib/caseId';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import {
	REPORT_ACTIONS,
	normaliseAppealReason,
	normaliseAppealStatus,
	type AppealReason,
	type AppealStatus,
	type ReportAction,
} from '@/shared/domain/enums';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';
import { applyReportAction } from '@/modules/reports/reportAction.service';
import { can } from '@/modules/auth/auth.middleware';
import {
	mailConfigured,
	notifyAdminNewAppealOrFlag,
	notifyAppealDecision,
} from '@/modules/notifications/mail.service';
import {
	REPORTER_MESSAGE_MAX,
	isAppealableStatus,
} from '@/modules/reports/reporterMessages';

/** List query (page/limit + status/reason/search filters). */
export interface ListQuery {
	page: number;
	limit: number;
	skip: number;
	/** One or many: ?status=received&status=in_review or ?status=received,in_review */
	status: string[];
	reason: string[];
	search?: string;
}

/**
 * Canonical appeal contract (frontend must match exactly):
 *  reason: incorrect_info | privacy_risk | institution_response | other
 *  status: received | in_review | upheld | rejected
 * Legacy backend values (privacy_violation, institutional_response,
 * resolved) are accepted on input and normalised; never stored/returned.
 */

const createAppealSchema = z
	.object({
		// Canonical Case ID (শি-০০৪২); Latin/bare-number spellings are
		// normalised by caseIdLookupValues. reportSlug/slug are accepted
		// aliases so a track/report-page CTA prefill can never diverge.
		caseId: z.string().trim().min(1).max(40).optional(),
		reportSlug: z.string().trim().min(1).max(40).optional(),
		slug: z.string().trim().min(1).max(40).optional(),
		reason: z.string().transform((v, ctx) => {
			const normalised = normaliseAppealReason(v);
			if (!normalised) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'আপিলের কারণ বেছে নিন',
				});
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
	})
	.refine((v) => Boolean(v.caseId || v.reportSlug || v.slug), {
		message: 'Case ID দিন',
		path: ['caseId'],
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
		status?: string;
	};
}

function transformAppeal(appeal: AppealLike, actorRole?: 'Admin' | 'Moderator') {
	const report =
		appeal.reportDoc ??
		(appeal.reportId &&
		typeof appeal.reportId === 'object' &&
		'caseId' in (appeal.reportId as Record<string, unknown>)
			? (appeal.reportId as AppealLike['reportDoc'])
			: undefined);
	return {
		id: String(appeal._id),
		reportId: report?._id
			? String(report._id)
			: String(appeal.reportId ?? ''),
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
		/** Current report status, so staff see the effect before deciding. */
		reportStatus: report?.status,
		/**
		 * Suggested (never auto-applied) report effect for an upheld
		 * appeal. Staff must still send reportAction explicitly.
		 */
		suggestedReportAction: suggestedReportAction(
			normaliseAppealReason(appeal.reason) ?? 'other',
		),
		/**
		 * Options THIS actor may choose: `remove` needs the Admin-only
		 * report:remove capability, so Moderators are not offered it
		 * (and the server rejects it with REPORT_REMOVE_FORBIDDEN).
		 */
		reportActionOptions:
			actorRole && !can(actorRole, 'report:remove')
				? REPORT_ACTIONS.filter((action) => action !== 'remove')
				: [...REPORT_ACTIONS],
		canRemoveReport: actorRole ? can(actorRole, 'report:remove') : undefined,
		receivedAt:
			appeal.createdAt instanceof Date
				? appeal.createdAt.toISOString()
				: appeal.createdAt,
		resolvedAt:
			appeal.resolvedAt instanceof Date
				? appeal.resolvedAt.toISOString()
				: appeal.resolvedAt,
	};
}

/** Create appeal (PUBLIC, rate-limited at the route). */
export async function createAppeal(body: unknown): Promise<ServiceResult> {
	const result = createAppealSchema.safeParse(body);
	if (!result.success) throw validationError(result.error);
	const { reason, contactEmail } = result.data;
	const caseId = (result.data.caseId ||
		result.data.reportSlug ||
		result.data.slug) as string;
	const description = (result.data.description ||
		result.data.detail) as string;

	const report = await Report.findOne({
		caseId: { $in: caseIdLookupValues(caseId) },
	}).select('_id status caseId');
	// Appeals are accepted for every publicly visible status
	// (published / resolved / archived) — the same set the track and
	// report pages show an appeal CTA for. Same response for missing
	// and non-public reports: sequential case IDs must not be usable
	// to probe for unpublished reports.
	if (!report || !isAppealableStatus(report.status)) {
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

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			id: appeal._id.toString(),
			caseId: appeal.caseId,
			reason: appeal.reason,
			status: appeal.status,
			reportStatus: report.status,
			notification: notification.status,
			/** Honest decision-email expectation for the success screen. */
			contactEmailStored: Boolean(contactEmail),
			mailConfigured: mailConfigured(),
		},
		message: 'আপিল জমা হয়েছে। রিভিউ করার পর জানানো হবে।',
	};
}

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
	if (report?.assignedTo && report.assignedTo.toString() !== user.id) {
		throw notFound();
	}
}

/** List appeals (staff: appeal:handle, assignment-scoped for Moderators). */
export async function listAppeals(
	actor: ActorContext,
	query: ListQuery,
): Promise<ServiceResult> {
	const user = actor.user!;
	const { page, limit, skip } = query;
	const filters: Record<string, unknown> = {};

	const statuses = [
		...new Set(
			query.status
				.map((value) => normaliseAppealStatus(value))
				.filter((value): value is AppealStatus => Boolean(value)),
		),
	];
	if (statuses.length > 0) {
		// Legacy stored value for upheld appeals.
		const stored = statuses.flatMap((status) =>
			status === 'upheld' ? ['upheld', 'resolved'] : [status],
		);
		filters.status = { $in: [...new Set(stored)] };
	}
	const reasons = [
		...new Set(
			query.reason
				.map((value) => normaliseAppealReason(value))
				.filter((value): value is AppealReason => Boolean(value)),
		),
	];
	if (reasons.length > 0) {
		const legacy: Partial<Record<AppealReason, string>> = {
			privacy_risk: 'privacy_violation',
			institution_response: 'institutional_response',
		};
		const stored = reasons.flatMap((reason) =>
			legacy[reason] ? [reason, legacy[reason] as string] : [reason],
		);
		filters.reason = { $in: [...new Set(stored)] };
	}
	const search = query.search;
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

	const [result] = await Appeal.aggregate(pipeline);
	const appeals = (result?.data ?? []) as AppealLike[];
	const total = (result?.total?.[0]?.count as number | undefined) ?? 0;

	return {
		data: appeals.map((appeal) => transformAppeal(appeal, user.role)),
		meta: paginationMeta(page, limit, total),
	};
}

/** Get appeal by ID (staff, assignment-scoped). */
export async function getAppealById(
	actor: ActorContext,
	id: string,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const appeal = await Appeal.findById(id)
		.populate('reportId', 'caseId title category institutionName status')
		.lean();
	if (!appeal) throw notFound();
	await assertAppealScope(
		(appeal.reportId as { _id?: unknown })?._id ?? appeal.reportId,
		user,
	);
	return {
		data: transformAppeal(appeal as unknown as AppealLike, user.role),
	};
}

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

/**
 * Suggestion only — shown to staff so the consequence is visible
 * before they choose. It is NEVER applied silently: an upheld appeal
 * must carry an explicit reportAction (see updateAppealStatus).
 */
function suggestedReportAction(reason: AppealReason): ReportAction {
	if (reason === 'privacy_risk') return 'remove';
	if (reason === 'institution_response') return 'none';
	return 'redact_review';
}

/** Decide appeal (staff, assignment-scoped). Final states are terminal. */
export async function updateAppealStatus(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const parsed = updateAppealSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const { status, resolution } = parsed.data;

	if ((status === 'upheld' || status === 'rejected') && !resolution?.trim()) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'সিদ্ধান্তের বিবরণ লিখুন।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	if (status === 'upheld' && !parsed.data.reportAction) {
		// No silent removal: upholding used to default to deleting the
		// report from the public surface without staff choosing it.
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'আপিল গৃহীত হলে নথির কী হবে তা বেছে নিন (reportAction: remove / redact_review / none)।',
			[
				{
					field: 'reportAction',
					message: 'নথির উপর প্রভাব স্পষ্টভাবে বেছে নিন',
					options: [...REPORT_ACTIONS],
				},
			],
			true,
			'REPORT_ACTION_REQUIRED',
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

	// Removal bypass guard: appeal:handle is held by Moderators, but
	// removing a published report requires report:remove (Admin).
	if (
		status === 'upheld' &&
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
		status === 'upheld' ? (parsed.data.reportAction as ReportAction) : 'none';

	// Apply the report effect first so a failure cannot leave a
	// decided appeal whose report was never changed.
	const reportEffect =
		status === 'upheld'
			? await applyReportAction({
					reportId: appeal.reportId,
					action: reportAction,
					actorId: user.id,
					actorRole: user.role,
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

	// The reporter learns the outcome in their token inbox even when
	// no contact email was given / mail is not configured.
	if (status === 'upheld' || status === 'rejected') {
		await Report.updateOne(
			{ _id: appeal.reportId },
			{
				$push: {
					reporterMessages: {
						$each: [
							{
								from: 'moderator',
								body: `আপিলের সিদ্ধান্ত: ${status === 'upheld' ? 'গৃহীত হয়েছে' : 'গৃহীত হয়নি'}। ${resolution ?? ''}`.trim(),
								kind: 'appeal_decision',
								author: new Types.ObjectId(user.id),
								at: new Date(),
							},
						],
						$slice: -REPORTER_MESSAGE_MAX,
					},
				},
			},
		);
	}

	await writeAuditLog({
		userId: user.id,
		action: 'appeal:status_change',
		targetType: 'appeal',
		targetId: appeal._id.toString(),
		details: {
			status,
			reason: appeal.reason,
			caseId: appeal.caseId,
			// Explicit staff choice, never a silent default.
			reportAction,
			reportActionExplicit: status === 'upheld',
			reportEffect,
			resolution,
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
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

	return {
		data: {
			...transformAppeal(
				appeal.toObject() as unknown as AppealLike,
				user.role,
			),
			reportEffect,
			notification: notification.status,
		},
	};
}

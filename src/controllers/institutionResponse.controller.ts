import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import InstitutionResponse from '@/models/institutionResponse.model';
import Report from '@/models/report.model';
import Institution from '@/models/institution.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest, type AuthUser } from '@/middlewares/auth.middleware';
import { paginationMeta, parsePagination } from '@/utils/pagination';
import { notifyInstitutionResponse } from '@/services/mail.service';
import { writeAuditLog } from '@/services/audit.service';
import { detectPii } from '@/utils/piiDetection';
import { caseIdLookupValues } from '@/utils/caseId';

/**
 * Institution right-to-reply.
 *  POST   /reports/:id/institution-responses   staff (appeal:handle)
 *  GET    /reports/:id/institution-responses   public (published only)
 *  PATCH  /institution-responses/:id           staff (hide/publish)
 *
 * Access scope: Admin anywhere; a Moderator only on reports assigned to
 * them or unassigned. contactEmail is visible ONLY to Admin or the
 * assigned Moderator — never to other staff or the public.
 * Response bodies are PII-scanned (they become public) and respondedAt
 * cannot be in the future.
 */

export interface InstitutionResponseLike {
	_id: unknown;
	reportId: unknown;
	institutionId?: unknown;
	body: string;
	responderName?: string;
	contactEmail?: string;
	verified?: boolean;
	status?: string;
	respondedAt?: Date;
	createdAt?: Date;
}

const createSchema = z
	.object({
		body: z.string().trim().min(10).max(5000),
		institutionId: z.string().trim().max(40).optional(),
		// The admin form also sends these; slug resolves the registry
		// record when no id is known, name is display context only.
		institutionSlug: z.string().trim().max(100).optional(),
		institutionName: z.string().trim().max(200).optional(),
		responderName: z.string().trim().max(200).optional(),
		contactEmail: z
			.string()
			.trim()
			.toLowerCase()
			.email('সঠিক ইমেইল দিন')
			.max(254)
			.optional()
			.or(z.literal('').transform(() => undefined)),
		verified: z.boolean().default(false),
		respondedAt: z.string().datetime().optional(),
	})
	.strict();

const updateSchema = z
	.object({
		status: z.enum(['published', 'hidden']).optional(),
		verified: z.boolean().optional(),
		body: z.string().trim().min(10).max(5000).optional(),
		respondedAt: z.string().datetime().optional(),
	})
	.strict()
	.refine((value) => Object.keys(value).length > 0, {
		message: 'কিছু বদলান',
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

function notFound(message = 'নথি পাওয়া যায়নি।'): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.NOT_FOUND,
		message,
		true,
		true,
		'NOT_FOUND',
	);
}

export function transformInstitutionResponse(
	doc: InstitutionResponseLike,
	options: { staff?: boolean; includeContactEmail?: boolean } = {},
): Record<string, unknown> {
	return {
		id: String(doc._id),
		reportId: String(doc.reportId),
		institutionId: doc.institutionId ? String(doc.institutionId) : '',
		body: doc.body,
		respondedAt:
			doc.respondedAt instanceof Date
				? doc.respondedAt.toISOString()
				: (doc.respondedAt ?? doc.createdAt),
		verified: doc.verified === true,
		...(options.staff
			? {
					status: doc.status,
					responderName: doc.responderName,
					...(options.includeContactEmail
						? { contactEmail: doc.contactEmail }
						: {}),
				}
			: {}),
	};
}

async function findReport(idOrCaseId: string) {
	const select = '_id caseId status institutionId institutionName assignedTo';
	if (Types.ObjectId.isValid(idOrCaseId)) {
		const byId = await Report.findById(idOrCaseId).select(select);
		if (byId) return byId;
	}
	if (idOrCaseId.length > 60) return null;
	return Report.findOne({
		caseId: { $in: caseIdLookupValues(idOrCaseId) },
	}).select(select);
}

type ReportScope = NonNullable<Awaited<ReturnType<typeof findReport>>>;

function isAssigned(report: ReportScope, user: AuthUser): boolean {
	return report.assignedTo?.toString() === user.id;
}

/** Moderator may handle responses only for assigned/unassigned reports. */
function assertHandleScope(report: ReportScope, user: AuthUser): void {
	if (
		user.role !== 'Admin' &&
		!isAssigned(report, user) &&
		report.assignedTo
	) {
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'শুধু দায়িত্বপ্রাপ্ত মডারেটর এই নথির জবাব পরিচালনা করতে পারবেন।',
			true,
			true,
			'FORBIDDEN',
		);
	}
}

function canSeeContactEmail(
	report: ReportScope,
	user: AuthUser | undefined,
): boolean {
	if (!user) return false;
	return user.role === 'Admin' || isAssigned(report, user);
}

function assertNoBlockingPii(body: string): void {
	const blocking = detectPii(body).filter(
		(finding) => finding.severity === 'high',
	);
	if (blocking.length > 0) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'জবাবের লেখায় ব্যক্তিগত তথ্য (PII) পাওয়া গেছে। সরিয়ে আবার চেষ্টা করুন।',
			[
				{
					field: 'body',
					labels: [...new Set(blocking.map((finding) => finding.label))],
				},
			],
			true,
			'PII_BLOCKED',
		);
	}
}

function parseRespondedAt(value: string | undefined): Date {
	if (!value) return new Date();
	const date = new Date(value);
	// Small clock-skew allowance; a future-dated reply is not credible.
	if (date.getTime() > Date.now() + 5 * 60 * 1000) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'জবাবের তারিখ ভবিষ্যতের হতে পারে না।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	return date;
}

export const createInstitutionResponse = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user!;
		const parsed = createSchema.safeParse(req.body);
		if (!parsed.success) throw validationError(parsed.error);
		assertNoBlockingPii(parsed.data.body);
		const respondedAt = parseRespondedAt(parsed.data.respondedAt);

		const report = await findReport(
			String(req.params.reportId ?? req.params.id ?? ''),
		);
		if (!report) throw notFound();
		assertHandleScope(report, user);
		if (report.status !== 'published') {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'শুধু প্রকাশিত নথিতে প্রতিষ্ঠানের জবাব যুক্ত করা যাবে।',
				true,
				true,
				'REPORT_NOT_PUBLISHED',
			);
		}

		let institutionId = report.institutionId;
		if (!parsed.data.institutionId && parsed.data.institutionSlug) {
			const bySlug = await Institution.findOne({
				slug: parsed.data.institutionSlug,
			}).select('_id');
			if (bySlug) institutionId = bySlug._id;
		}
		if (parsed.data.institutionId) {
			if (!Types.ObjectId.isValid(parsed.data.institutionId)) {
				throw new ApiError(
					Constants.HTTP_STATUS.BAD_REQUEST,
					'প্রতিষ্ঠান সঠিক নয়।',
					true,
					true,
					'VALIDATION_ERROR',
				);
			}
			const inst = await Institution.findById(
				parsed.data.institutionId,
			).select('_id');
			if (!inst) throw notFound('প্রতিষ্ঠান পাওয়া যায়নি।');
			institutionId = inst._id;
		}

		const response = await InstitutionResponse.create({
			reportId: report._id,
			institutionId,
			body: parsed.data.body,
			responderName: parsed.data.responderName,
			contactEmail: parsed.data.contactEmail,
			verified: parsed.data.verified,
			status: 'published',
			createdBy: user.id,
			respondedAt,
		});

		await writeAuditLog({
			userId: user.id,
			action: 'institution_response:create',
			targetType: 'institution_response',
			targetId: response._id.toString(),
			details: {
				reportId: report._id.toString(),
				caseId: report.caseId,
				institutionId: institutionId?.toString(),
				verified: response.verified,
			},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		const notification = await notifyInstitutionResponse({
			caseId: report.caseId,
			institutionName: report.institutionName,
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: {
				...transformInstitutionResponse(
					response.toObject() as InstitutionResponseLike,
					{
						staff: true,
						includeContactEmail: canSeeContactEmail(report, user),
					},
				),
				notification: notification.status,
			},
			message: 'প্রতিষ্ঠানের জবাব যুক্ত হয়েছে।',
		});
	} catch (err) {
		next(err);
	}
};

export const listInstitutionResponses = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user;
		const { page, limit, skip } = parsePagination(req, 20, 50);
		const report = await findReport(
			String(req.params.reportId ?? req.params.id ?? ''),
		);
		if (!report) throw notFound();

		const internal =
			user?.role === 'Admin' ||
			(user?.role === 'Moderator' &&
				(isAssigned(report, user) || !report.assignedTo));
		if (!internal && report.status !== 'published') throw notFound();

		const filters: Record<string, unknown> = { reportId: report._id };
		if (!internal) filters.status = 'published';
		const includeContactEmail = canSeeContactEmail(report, user);

		const [rows, total] = await Promise.all([
			InstitutionResponse.find(filters)
				.select(includeContactEmail ? '+contactEmail' : '')
				.sort({ respondedAt: 1 })
				.skip(skip)
				.limit(limit)
				.lean(),
			InstitutionResponse.countDocuments(filters),
		]);

		res.json({
			success: true,
			data: rows.map((row) =>
				transformInstitutionResponse(row as InstitutionResponseLike, {
					staff: internal,
					includeContactEmail,
				}),
			),
			meta: paginationMeta(page, limit, total),
		});
	} catch (err) {
		next(err);
	}
};

export const updateInstitutionResponse = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const user = (req as AuthRequest).user!;
		const { id } = req.params;
		if (!Types.ObjectId.isValid(String(id))) {
			throw notFound('জবাব পাওয়া যায়নি।');
		}
		const parsed = updateSchema.safeParse(req.body);
		if (!parsed.success) throw validationError(parsed.error);
		if (parsed.data.body) assertNoBlockingPii(parsed.data.body);
		const respondedAt = parsed.data.respondedAt
			? parseRespondedAt(parsed.data.respondedAt)
			: undefined;

		const existing = await InstitutionResponse.findById(id).select('reportId');
		if (!existing) throw notFound('জবাব পাওয়া যায়নি।');
		const report = await findReport(existing.reportId.toString());
		if (!report) throw notFound();
		assertHandleScope(report, user);

		const response = await InstitutionResponse.findByIdAndUpdate(
			id,
			{
				...(parsed.data.status ? { status: parsed.data.status } : {}),
				...(parsed.data.verified !== undefined
					? { verified: parsed.data.verified }
					: {}),
				...(parsed.data.body ? { body: parsed.data.body } : {}),
				...(respondedAt ? { respondedAt } : {}),
			},
			{ new: true, runValidators: true },
		).select('+contactEmail');
		if (!response) throw notFound('জবাব পাওয়া যায়নি।');

		await writeAuditLog({
			userId: user.id,
			action: 'institution_response:update',
			targetType: 'institution_response',
			targetId: response._id.toString(),
			details: {
				status: parsed.data.status,
				verified: parsed.data.verified,
				bodyChanged: Boolean(parsed.data.body),
			},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: transformInstitutionResponse(
				response.toObject() as InstitutionResponseLike,
				{
					staff: true,
					includeContactEmail: canSeeContactEmail(report, user),
				},
			),
		});
	} catch (err) {
		next(err);
	}
};

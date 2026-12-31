import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { createHash, randomBytes } from 'crypto';
import { z } from 'zod';
import Institution from '@/models/institution.model';
import Report from '@/models/report.model';
import { writeAuditLog } from '@/services/audit.service';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import {
	escapeRegExp,
	paginationMeta,
	parsePagination,
	stringListQueryParam,
	stringQueryParam,
} from '@/utils/pagination';
import { liveInstitutionCounts } from '@/services/institutionLink.service';
import {
	institutionCandidates,
	institutionMentions,
} from '@/services/candidates.service';

/**
 * Canonical create contract (matches the admin registry form):
 * slug/category/type/area are optional — the server generates a slug
 * and applies honest defaults (other/government/unknown) instead of
 * rejecting a form that never collects a slug.
 */
const createInstitutionSchema = z
	.object({
		slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/).optional(),
		nameBn: z.string().trim().min(3).max(200),
		nameEn: z.string().trim().max(200).optional(),
		category: z.string().trim().min(1).max(100).default('other'),
		type: z.string().trim().min(1).max(100).default('government'),
		area: z.string().trim().min(1).max(100).default('unknown'),
		address: z.string().trim().max(500).optional(),
		description: z.string().trim().max(2000).optional(),
		officeLevel: z.string().trim().max(50).optional(),
		website: z
			.string()
			.trim()
			.max(500)
			.refine(
				(value) => !value || /^https:\/\/[^\s]+$/.test(value),
				'ওয়েবসাইটের ঠিকানা https:// দিয়ে শুরু হতে হবে',
			)
			.optional(),
		status: z.enum(['active', 'archived']).optional(),
	})
	.strict();

function generateInstitutionSlug(nameBn: string, nameEn?: string): string {
	const latin = (nameEn ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
	if (latin.length >= 2) return latin;
	const digest = createHash('sha256').update(nameBn).digest('hex').slice(0, 10);
	return `institution-${digest}`;
}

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

/**
 * List institutions (PUBLIC)
 * Canonical list shape: { success, data: [...], meta: {page,limit,total,totalPages} }
 */
export const listInstitutions = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { page, limit, skip } = parsePagination(req);
		const filters: Record<string, unknown> = {};
		// Archived institutions leave the public directory. An Admin may
		// explicitly request them (?status=all|archived) for registry work.
		const requestedStatus = stringQueryParam(req, 'status', 20);
		const isAdmin = (req as AuthRequest).user?.role === 'Admin';
		if (isAdmin && requestedStatus === 'archived') {
			filters.status = 'archived';
		} else if (!(isAdmin && requestedStatus === 'all')) {
			filters.status = { $ne: 'archived' };
		}

		// Only plain string/list values are accepted — object values such
		// as ?category[$ne]=x are ignored rather than reaching the query.
		// Multi-value filters: ?category=a,b or ?category=a&category=b
		// (also category[]/area[] array style from the frontend).
		const categories = [
			...stringListQueryParam(req, 'category'),
			...stringListQueryParam(req, 'category[]'),
		];
		const areas = [
			...stringListQueryParam(req, 'area'),
			...stringListQueryParam(req, 'area[]'),
		];
		const types = stringListQueryParam(req, 'type');
		const search = stringQueryParam(req, 'search', 120);
		if (categories.length > 0) filters.category = { $in: categories };
		if (areas.length > 0) filters.area = { $in: areas };
		if (types.length > 0) filters.type = { $in: types };
		if (search) {
			const term = escapeRegExp(search);
			filters.$or = [
				{ nameBn: { $regex: term, $options: 'i' } },
				{ nameEn: { $regex: term, $options: 'i' } },
			];
		}

		const [institutions, total] = await Promise.all([
			Institution.find(filters)
				.sort({ reportCount: -1 })
				.skip(skip)
				.limit(limit)
				.lean(),
			Institution.countDocuments(filters),
		]);

		const counts = await liveInstitutionCounts(institutions.map((i) => i._id));
		res.json({
			success: true,
			data: institutions.map((inst) => ({
				...inst,
				reportCount: counts.get(String(inst._id))?.reportCount ?? 0,
				verifiedReportCount:
					counts.get(String(inst._id))?.verifiedReportCount ?? 0,
			})),
			meta: paginationMeta(page, limit, total),
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Get institution by slug (PUBLIC)
 */
export const getInstitutionBySlug = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const slug = String(req.params.slug ?? '');
		if (!/^[a-z0-9-]{2,100}$/.test(slug)) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		const isAdmin = (req as AuthRequest).user?.role === 'Admin';
		const institution = await Institution.findOne(
			isAdmin ? { slug } : { slug, status: { $ne: 'archived' } },
		).lean();

		if (!institution) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		// Get related published reports
		const reports = await Report.find({
			institutionId: institution._id,
			status: 'published',
		})
			.sort({ publishedAt: -1 })
			.limit(10)
			.select('caseId title summary category status area institutionName incidentDate verificationLevel publishedAt')
			.lean();

		const counts = await liveInstitutionCounts([institution._id]);
		res.json({
			success: true,
			data: {
				...institution,
				reportCount: counts.get(String(institution._id))?.reportCount ?? 0,
				verifiedReportCount:
					counts.get(String(institution._id))?.verifiedReportCount ?? 0,
				recentReports: reports.map((r) => ({
					...r,
					id: String(r._id),
					slug: r.caseId,
				})),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Create institution (ADMIN only)
 */
export const createInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const result = createInstitutionSchema.safeParse(req.body);

		if (!result.success) {
			throw validationError(result.error);
		}

		let slug =
			result.data.slug ??
			generateInstitutionSlug(result.data.nameBn, result.data.nameEn);
		const existing = await Institution.findOne({ slug }).select('_id').lean();
		if (existing && result.data.slug) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'এই slug দিয়ে ইতিমধ্যে একটি প্রতিষ্ঠান আছে।',
				true,
				true,
				'DUPLICATE_SLUG',
			);
		}
		if (existing) {
			slug = `${slug}-${randomBytes(3).toString('hex')}`;
		}

		const institution = await Institution.create({ ...result.data, slug });

		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'institution:create',
			targetType: 'institution',
			targetId: institution._id.toString(),
			details: { slug: institution.slug, nameBn: institution.nameBn },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: institution,
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Update institution (ADMIN only)
 */
export const updateInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		// Accept ObjectId or slug (registry UIs have held both).
		const rawId = String(req.params.id);
		const resolved = Types.ObjectId.isValid(rawId)
			? rawId
			: (await Institution.findOne({ slug: rawId }).select('_id').lean())
					?._id?.toString();
		if (!resolved) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}
		const id = resolved;

		const parsed = createInstitutionSchema
			.partial()
			.strict()
			.refine((value) => Object.keys(value).length > 0, {
				message: 'কিছু বদলান',
			})
			.safeParse(req.body);
		if (!parsed.success) {
			throw validationError(parsed.error);
		}
		const updateData = parsed.data;

		if (updateData.slug) {
			const clash = await Institution.findOne({
				slug: updateData.slug,
				_id: { $ne: id },
			}).select('_id');
			if (clash) {
				throw new ApiError(
					Constants.HTTP_STATUS.CONFLICT,
					'এই slug দিয়ে ইতিমধ্যে একটি প্রতিষ্ঠান আছে।',
					true,
					true,
					'DUPLICATE_SLUG',
				);
			}
		}

		const institution = await Institution.findByIdAndUpdate(id, updateData, {
			new: true,
			runValidators: true,
		});

		if (!institution) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'institution:update',
			targetType: 'institution',
			targetId: institution._id.toString(),
			details: updateData,
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: institution,
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Delete institution (ADMIN only)
 */
export const deleteInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const rawId = String(req.params.id);
		const resolved = Types.ObjectId.isValid(rawId)
			? rawId
			: (await Institution.findOne({ slug: rawId }).select('_id').lean())
					?._id?.toString();
		if (!resolved) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}
		const id = resolved;

		const institution = await Institution.findById(id);

		if (!institution) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		const reportCount = await Report.countDocuments({ institutionId: id });
		if (reportCount > 0) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'সংযুক্ত নথি থাকায় এই প্রতিষ্ঠান মুছা যাবে না।',
				true,
				true,
				'INSTITUTION_IN_USE',
			);
		}

		await institution.deleteOne();

		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'institution:delete',
			targetType: 'institution',
			targetId: String(id),
			details: { slug: institution.slug, nameBn: institution.nameBn },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: null,
			message: 'প্রতিষ্ঠান মুছে ফেলা হয়েছে।',
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Institution candidates (ADMIN only: institution:write).
 * Unmatched institution names from reports, for registry curation.
 * Shape: { success, data: [{name, area, reportCount, caseIds, latestAt}], meta }
 */
export const listInstitutionCandidates = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { page, limit } = parsePagination(req);
		const search = stringQueryParam(req, 'search', 120);
		const existing = await Institution.find().select('nameBn nameEn').limit(10000).lean();
		const result = await institutionCandidates({
			search,
			page,
			limit,
			excludeNames: existing.flatMap((i) => [i.nameBn, i.nameEn ?? '']),
		});
		res.json({ success: true, ...result });
	} catch (err) {
		next(err);
	}
};

/**
 * Institution mentions (PUBLIC, published reports only).
 * Same row shape as candidates; no unpublished data can appear here.
 */
export const listInstitutionMentions = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { page, limit } = parsePagination(req);
		const search = stringQueryParam(req, 'search', 120);
		const result = await institutionMentions({ search, page, limit });
		res.json({ success: true, ...result });
	} catch (err) {
		next(err);
	}
};

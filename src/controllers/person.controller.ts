import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { createHash, randomBytes } from 'crypto';
import Institution from '@/models/institution.model';
import { z } from 'zod';
import Person from '@/models/person.model';
import { writeAuditLog } from '@/services/audit.service';
import {
	findPersonReports,
	recomputePersonCounts,
} from '@/services/personLink.service';
import { moderatorReadScope } from '@/utils/moderationPolicy';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import {
	escapeRegExp,
	paginationMeta,
	parsePagination,
	stringQueryParam,
} from '@/utils/pagination';
import { personCandidates } from '@/services/candidates.service';

const VISIBILITIES = ['hidden', 'published', 'redacted'] as const;

/**
 * Frontend vocabulary is hidden | approved | official_record; storage
 * keeps hidden | published | redacted. Both spellings are accepted on
 * input and normalised; responses carry the storage value, which the
 * frontend adapter already maps back.
 */
const visibilityInput = z
	.enum(['hidden', 'published', 'redacted', 'approved', 'official_record'])
	.transform((value) =>
		value === 'approved'
			? ('published' as const)
			: value === 'official_record'
				? ('redacted' as const)
				: value,
	);

const createPersonSchema = z
	.object({
		slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/).optional(),
		name: z.string().trim().min(2).max(120).optional(),
		// The admin registry form sends fullName; accept both spellings.
		fullName: z.string().trim().min(2).max(120).optional(),
		designation: z.string().trim().max(120).optional(),
		institutionId: z.string().trim().max(40).optional(),
		institutionSlug: z.string().trim().max(100).optional(),
		publicNote: z.string().trim().max(1000).optional(),
		nameVisibility: visibilityInput.default('hidden'),
	})
	.strict()
	.refine((value) => Boolean(value.name || value.fullName), {
		message: 'নাম লিখুন',
		path: ['fullName'],
	});

function generatePersonSlug(name: string): string {
	const latin = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
	if (latin.length >= 2) return latin;
	const digest = createHash('sha256').update(name).digest('hex').slice(0, 10);
	return `person-${digest}`;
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
 * List people. Hidden/redacted people are Admin-only: public callers and
 * Moderators only ever see published people.
 * Canonical list shape: { success, data: [...], meta }
 */
export const listPeople = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const isAdmin = (req as AuthRequest).user?.role === 'Admin';
		const { page, limit, skip } = parsePagination(req);
		const filters: Record<string, unknown> = {};

		if (!isAdmin) {
			filters.nameVisibility = 'published';
		} else {
			const visibility = stringQueryParam(req, 'visibility', 20);
			if (
				visibility &&
				(VISIBILITIES as readonly string[]).includes(visibility)
			) {
				filters.nameVisibility = visibility;
			}
		}

		const search = stringQueryParam(req, 'search', 120);
		if (search) {
			filters.name = { $regex: escapeRegExp(search), $options: 'i' };
		}

		const [people, total] = await Promise.all([
			Person.find(filters)
				.sort({ reportCount: -1 })
				.skip(skip)
				.limit(limit)
				.lean(),
			Person.countDocuments(filters),
		]);

		res.json({
			success: true,
			data: people,
			meta: paginationMeta(page, limit, total),
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Get person by slug. Hidden/redacted: Admin only. Related reports use
 * normalised name matching and the caller's report read scope.
 */
export const getPersonBySlug = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const user = (req as AuthRequest).user;
		const isAdmin = user?.role === 'Admin';
		const slug = String(req.params.slug ?? '');
		if (!/^[a-z0-9-]{2,100}$/.test(slug)) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'ব্যক্তির তথ্য পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		const filters: Record<string, unknown> = { slug };
		if (!isAdmin) {
			filters.nameVisibility = 'published';
		}

		const person = await Person.findOne(filters).lean();

		if (!person) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'ব্যক্তির তথ্য পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		const reportFilters: Record<string, unknown> = !user
			? { status: 'published' }
			: user.role === 'Moderator'
				? moderatorReadScope(user)
				: {};
		const reports = await findPersonReports(person, reportFilters, 20);

		res.json({
			success: true,
			data: {
				...person,
				reports,
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Create person (ADMIN only)
 */
export const createPerson = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const result = createPersonSchema.safeParse(req.body);

		if (!result.success) {
			throw validationError(result.error);
		}

		const name = (result.data.name ?? result.data.fullName) as string;
		let slug = result.data.slug ?? generatePersonSlug(name);
		const existing = await Person.findOne({ slug }).select('_id').lean();
		if (existing && result.data.slug) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'এই slug দিয়ে ইতিমধ্যে একজন ব্যক্তি আছেন।',
				true,
				true,
				'DUPLICATE_SLUG',
			);
		}
		if (existing) slug = `${slug}-${randomBytes(3).toString('hex')}`;

		// Resolve the optional institution link by id or slug; an unknown
		// slug is stored as given so the registry can fix it later, but a
		// malformed id is rejected.
		let institutionId: Types.ObjectId | undefined;
		if (result.data.institutionId) {
			if (!Types.ObjectId.isValid(result.data.institutionId)) {
				throw new ApiError(
					Constants.HTTP_STATUS.BAD_REQUEST,
					'প্রতিষ্ঠান সঠিক নয়।',
					true,
					true,
					'VALIDATION_ERROR',
				);
			}
			institutionId = new Types.ObjectId(result.data.institutionId);
		} else if (result.data.institutionSlug) {
			const institution = await Institution.findOne({
				slug: result.data.institutionSlug,
			})
				.select('_id')
				.lean();
			if (institution) institutionId = institution._id as Types.ObjectId;
		}

		const person = await Person.create({
			slug,
			name,
			designation: result.data.designation,
			institutionId,
			institutionSlug: result.data.institutionSlug,
			publicNote: result.data.publicNote,
			nameVisibility: result.data.nameVisibility,
		});
		await recomputePersonCounts(person._id);
		const refreshed = await Person.findById(person._id).lean();

		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'person:create',
			targetType: 'person',
			targetId: person._id.toString(),
			details: { slug: person.slug, name: person.name },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: refreshed ?? person,
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Update person visibility (ADMIN only)
 */
export const updatePersonVisibility = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const { id } = req.params;
		const rawId = String(id);
		const resolvedId = Types.ObjectId.isValid(rawId)
			? rawId
			: (await Person.findOne({ slug: rawId }).select('_id').lean())
					?._id?.toString();
		if (!resolvedId) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'ব্যক্তির তথ্য পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}
		const parsed = z
			.object({
				nameVisibility: visibilityInput.optional(),
				visibility: visibilityInput.optional(),
			})
			.strict()
			.refine((value) => value.nameVisibility || value.visibility, {
				message: 'প্রকাশের স্তর বেছে নিন',
			})
			.safeParse(req.body);
		if (!parsed.success) {
			throw validationError(parsed.error);
		}
		const nameVisibility = (parsed.data.nameVisibility ??
			parsed.data.visibility) as (typeof VISIBILITIES)[number];

		const person = await Person.findByIdAndUpdate(
			resolvedId,
			{ nameVisibility },
			{ new: true, runValidators: true },
		);

		if (!person) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'ব্যক্তির তথ্য পাওয়া যায়নি।',
				true,
				true,
				'NOT_FOUND',
			);
		}

		await recomputePersonCounts(person._id);
		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'person:visibility_change',
			targetType: 'person',
			targetId: person._id.toString(),
			details: { nameVisibility },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: person,
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Person candidates (ADMIN only: person:write).
 * Accused names from reports with no registry record yet. Admin-only
 * because it includes names from unpublished reports.
 * Shape: { success, data: [{name, designation, reportCount, caseIds, latestAt}], meta }
 */
export const listPersonCandidates = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { page, limit } = parsePagination(req);
		const search = stringQueryParam(req, 'search', 120);
		const existing = await Person.find().select('name').limit(10000).lean();
		const result = await personCandidates({
			search,
			page,
			limit,
			excludeNames: existing.map((person) => person.name),
		});
		res.json({ success: true, ...result });
	} catch (err) {
		next(err);
	}
};

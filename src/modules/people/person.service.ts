import { Types } from 'mongoose';
import { createHash, randomBytes } from 'crypto';
import Institution from '@/modules/institutions/institution.model';
import { z } from 'zod';
import Person from '@/modules/people/person.model';
import { writeAuditLog } from '@/modules/admin/audit.service';
import {
	findPersonReports,
	recomputePersonCounts,
} from '@/modules/people/personLink.service';
import { moderatorReadScope } from '@/modules/reports/moderationPolicy';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';
import { personCandidates } from '@/modules/candidates/candidates.service';
import Report from '@/modules/reports/report.model';
import {
	PUBLIC_REPORT_STATUSES,
	computeReportMetrics,
	countBy,
	type MetricReportRow,
} from '@/shared/lib/reportMetrics';
import {
	loadEvidenceSets,
	loadPublishedResponses,
} from '@/modules/statistics/metricsData';

/** List query for GET /people (search + pagination already supported). */
export interface ListPeopleQuery {
	page: number;
	limit: number;
	skip: number;
	visibility?: string;
	search?: string;
}

export interface CandidatesQuery {
	page: number;
	limit: number;
	search?: string;
}

const VISIBILITIES = [
	'hidden',
	'published',
	'official_record',
	'redacted',
] as const;

/**
 * States in which a person's name may appear publicly. Everything
 * else (hidden, legacy redacted, unknown) is fail-closed: Admin-only.
 */
export const PUBLIC_NAME_VISIBILITIES = [
	'published',
	'official_record',
] as const;

/**
 * Frontend vocabulary is hidden | approved | official_record, where
 * BOTH approved and official_record mean "name published" (the latter
 * on an official-record basis). Storage keeps that meaning:
 * approved -> published, official_record -> official_record, and both
 * are public. (Previously official_record was stored as the
 * non-public 'redacted', inverting the admin's choice: choosing
 * "publish on official record" hid the person entirely.)
 */
const visibilityInput = z
	.enum(['hidden', 'published', 'redacted', 'approved', 'official_record'])
	.transform((value) =>
		value === 'approved' ? ('published' as const) : value,
	);

/** Normalise an admin list filter (either vocabulary) to storage. */
function normaliseVisibilityFilter(
	value: string | undefined,
): (typeof VISIBILITIES)[number] | undefined {
	if (!value) return undefined;
	if (value === 'approved') return 'published';
	return (VISIBILITIES as readonly string[]).includes(value)
		? (value as (typeof VISIBILITIES)[number])
		: undefined;
}

const createPersonSchema = z
	.object({
		slug: z
			.string()
			.min(2)
			.max(100)
			.regex(/^[a-z0-9-]+$/)
			.optional(),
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

export interface PersonInstitutionRef {
	id: string;
	nameBn: string;
	nameEn?: string;
	slug: string;
	area?: string;
}

interface PersonLike {
	_id: unknown;
	institutionId?: unknown;
	institutionSlug?: string;
}

/**
 * Resolve each person's registry institution to the object the
 * frontend adapter actually reads (`institution: {id, nameBn, slug}`).
 * The flat institutionId/institutionSlug fields stay on the payload;
 * without this object the institution line never rendered anywhere.
 * Resolution is by id first, then slug; unresolved links yield null,
 * never a guessed institution.
 */
async function resolvePersonInstitutions(
	people: PersonLike[],
): Promise<Map<string, PersonInstitutionRef | null>> {
	const result = new Map<string, PersonInstitutionRef | null>();
	if (people.length === 0) return result;
	const ids = [
		...new Set(
			people
				.map((person) => person.institutionId)
				.filter(Boolean)
				.map(String),
		),
	];
	const slugs = [
		...new Set(
			people
				.map((person) => person.institutionSlug)
				.filter((slug): slug is string => Boolean(slug)),
		),
	];
	const institutions =
		ids.length > 0 || slugs.length > 0
			? await Institution.find({
					$or: [
						...(ids.length > 0 ? [{ _id: { $in: ids } }] : []),
						...(slugs.length > 0 ? [{ slug: { $in: slugs } }] : []),
					],
				})
					.select('nameBn nameEn slug area')
					.lean()
			: [];
	const byId = new Map(institutions.map((inst) => [String(inst._id), inst]));
	const bySlug = new Map(institutions.map((inst) => [inst.slug, inst]));
	for (const person of people) {
		const inst =
			(person.institutionId
				? byId.get(String(person.institutionId))
				: undefined) ??
			(person.institutionSlug
				? bySlug.get(person.institutionSlug)
				: undefined);
		result.set(
			String(person._id),
			inst
				? {
						id: String(inst._id),
						nameBn: inst.nameBn,
						nameEn: inst.nameEn,
						slug: inst.slug,
						area: inst.area,
					}
				: null,
		);
	}
	return result;
}

/**
 * List people. Only published / official_record people are public;
 * hidden and legacy-redacted people are Admin-only (Moderators get the
 * public view).
 * Canonical list shape: { success, data: [...], meta }
 */
export async function listPeople(
	actor: ActorContext,
	query: ListPeopleQuery,
): Promise<ServiceResult> {
	const isAdmin = actor.user?.role === 'Admin';
	const { page, limit, skip } = query;
	const filters: Record<string, unknown> = {};

	if (!isAdmin) {
		filters.nameVisibility = { $in: [...PUBLIC_NAME_VISIBILITIES] };
	} else {
		const visibility = normaliseVisibilityFilter(query.visibility);
		if (visibility) {
			filters.nameVisibility = visibility;
		}
	}

	const search = query.search;
	if (search) {
		// The UI promises name / designation / institution search.
		const term = { $regex: escapeRegExp(search), $options: 'i' };
		const matchingInstitutions = await Institution.find({
			$or: [{ nameBn: term }, { nameEn: term }],
		})
			.select('_id slug')
			.limit(100)
			.lean();
		filters.$or = [
			{ name: term },
			{ designation: term },
			...(matchingInstitutions.length > 0
				? [
						{
							institutionId: {
								$in: matchingInstitutions.map(
									(inst) => inst._id,
								),
							},
						},
						{
							institutionSlug: {
								$in: matchingInstitutions.map(
									(inst) => inst.slug,
								),
							},
						},
					]
				: []),
		];
	}

	const [people, total] = await Promise.all([
		Person.find(filters)
			.sort({ reportCount: -1 })
			.skip(skip)
			.limit(limit)
			.lean(),
		Person.countDocuments(filters),
	]);

	const institutionsByPerson = await resolvePersonInstitutions(people);
	return {
		data: people.map((person) => ({
			...person,
			institution: institutionsByPerson.get(String(person._id)) ?? null,
		})),
		meta: paginationMeta(page, limit, total),
	};
}

/**
 * Get person by slug. Non-public states: Admin only (404 otherwise).
 * Related reports use
 * normalised name matching and the caller's report read scope.
 */
export async function getPersonBySlug(
	actor: ActorContext,
	slug: string,
): Promise<ServiceResult> {
	const user = actor.user;
	const isAdmin = user?.role === 'Admin';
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
		filters.nameVisibility = { $in: [...PUBLIC_NAME_VISIBILITIES] };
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

	// Public scope is published-ever: a resolved report stays on the
	// person's record (labelled by its status) instead of vanishing.
	const reportFilters: Record<string, unknown> = !user
		? { status: { $in: [...PUBLIC_REPORT_STATUSES] } }
		: user.role === 'Moderator'
			? moderatorReadScope(user)
			: {};
	const REPORTS_LIMIT = 20;
	const matched = await findPersonReports(person, reportFilters, 500);
	const reports = matched.slice(0, REPORTS_LIMIT);

	// Metrics over the full matched set (not just the 20 shown):
	// money requested/paid split + median, byCategory/byStatus/
	// byVerification, evidence/response rates, recent-90, trend.
	const metricRows = (await Report.find({
		_id: { $in: matched.map((row) => row._id) },
	})
		.select(
			'caseId title category status verificationLevel area institutionId institutionName institutionNameUnknown moneyAmount moneyType officialFee publishedAt createdAt',
		)
		.lean()) as MetricReportRow[];
	const metricIds = metricRows.map((row) => String(row._id));
	const [evidenceSets, responses, institutionsByPerson] = await Promise.all([
		loadEvidenceSets(metricIds),
		loadPublishedResponses(metricIds),
		resolvePersonInstitutions([person]),
	]);
	const metrics = computeReportMetrics(metricRows, {
		evidence: evidenceSets,
		responses,
	});

	// Institutions/areas the matched reports actually involve.
	const involvedIds = [
		...new Set(
			metricRows
				.map((row) => row.institutionId)
				.filter(Boolean)
				.map(String),
		),
	];
	const involvedRegistry =
		involvedIds.length > 0
			? await Institution.find({ _id: { $in: involvedIds } })
					.select('nameBn slug')
					.lean()
			: [];
	const involvedById = new Map(
		involvedRegistry.map((inst) => [String(inst._id), inst]),
	);
	const involvedGroups = new Map<string, MetricReportRow[]>();
	for (const row of metricRows) {
		const key = row.institutionId
			? `id:${String(row.institutionId)}`
			: !row.institutionNameUnknown && row.institutionName?.trim()
				? `name:${row.institutionName.trim().toLowerCase()}`
				: null;
		if (!key) continue;
		const group = involvedGroups.get(key) ?? [];
		group.push(row);
		involvedGroups.set(key, group);
	}
	const institutionsInvolved = [...involvedGroups.entries()]
		.map(([key, group]) => {
			const registry = key.startsWith('id:')
				? involvedById.get(key.slice(3))
				: undefined;
			return {
				name: registry?.nameBn ?? group[0].institutionName ?? '',
				...(registry
					? {
							institutionId: String(registry._id),
							slug: registry.slug,
						}
					: {}),
				linked: Boolean(registry),
				count: group.length,
			};
		})
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
	const areasInvolved = countBy(metricRows, (row) => row.area?.trim()).map(
		(row) => ({ area: row.key, count: row.count }),
	);

	return {
		data: {
			...person,
			institution: institutionsByPerson.get(String(person._id)) ?? null,
			metrics,
			/** 'public' = published+resolved; 'staff' = caller's wider scope. */
			metricsScope: !user ? 'public' : 'staff',
			institutionsInvolved,
			areasInvolved,
			reports,
			reportsMeta: {
				total: matched.length,
				returned: reports.length,
				limit: REPORTS_LIMIT,
				// Name matching scans at most 500 candidates; say so
				// instead of silently saturating.
				truncated: matched.length >= 500,
			},
		},
	};
}

/**
 * Create person (ADMIN only)
 */
export async function createPerson(
	actor: ActorContext,
	body: unknown,
): Promise<ServiceResult> {
	const result = createPersonSchema.safeParse(body);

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
		userId: actor.user!.id,
		action: 'person:create',
		targetType: 'person',
		targetId: person._id.toString(),
		details: { slug: person.slug, name: person.name },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return { status: Constants.HTTP_STATUS.CREATED, data: refreshed ?? person };
}

/**
 * Update person visibility (ADMIN only)
 */
export async function updatePersonVisibility(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const rawId = String(id);
	const resolvedId = Types.ObjectId.isValid(rawId)
		? rawId
		: (
				await Person.findOne({ slug: rawId }).select('_id').lean()
			)?._id?.toString();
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
		.safeParse(body);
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
		userId: actor.user!.id,
		action: 'person:visibility_change',
		targetType: 'person',
		targetId: person._id.toString(),
		details: { nameVisibility },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: person,
	};
}

/**
 * Person candidates (ADMIN only: person:write).
 * Accused names from reports with no registry record yet. Admin-only
 * because it includes names from unpublished reports.
 * Shape: { success, data: [{name, designation, reportCount, caseIds, latestAt}], meta }
 */
export async function listPersonCandidates(
	query: CandidatesQuery,
): Promise<ServiceResult> {
	const { page, limit } = query;
	const search = query.search;
	const existing = await Person.find().select('name').limit(10000).lean();
	const result = await personCandidates({
		search,
		page,
		limit,
		excludeNames: existing.map((person) => person.name),
	});
	return result;
}

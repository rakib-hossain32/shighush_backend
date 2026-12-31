import { Types } from 'mongoose';
import { createHash, randomBytes } from 'crypto';
import { z } from 'zod';
import Institution from '@/modules/institutions/institution.model';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import {
	transformInstitutionResponse,
	type InstitutionResponseLike,
} from '@/modules/institutions/institutionResponse.service';
import Report from '@/modules/reports/report.model';
import {
	PUBLIC_REPORT_STATUSES,
	computeReportMetrics,
	type MetricReportRow,
	type ReportMetrics,
} from '@/shared/lib/reportMetrics';
import {
	loadEvidenceResponseCounts,
	loadEvidenceSets,
	loadPublishedResponses,
} from '@/modules/statistics/metricsData';
import { writeAuditLog } from '@/modules/admin/audit.service';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';
import {
	liveInstitutionCounts,
	normaliseName,
	recomputeInstitutionCounts,
} from '@/modules/institutions/institutionLink.service';
import {
	dismissCandidate,
	institutionCandidates,
	institutionMentions,
} from '@/modules/candidates/candidates.service';

/** List query for GET /institutions. */
export interface ListInstitutionsQuery {
	page: number;
	limit: number;
	skip: number;
	status?: string;
	categories: string[];
	areas: string[];
	types: string[];
	search?: string;
	/** Frontend group: union_parishad|government_office|healthcare|education|other */
	group?: string;
}

/**
 * Frontend institution groups mapped onto the stored category/type
 * vocabulary. A group matches when EITHER the category or the type is
 * in its set, so records created with either spelling are found.
 * `other` means "matches none of the named groups".
 */
const INSTITUTION_GROUPS: Record<
	string,
	{ categories: string[]; types: string[] }
> = {
	union_parishad: {
		categories: ['union_parishad'],
		types: ['union_parishad'],
	},
	government_office: {
		categories: [
			'government',
			'government_office',
			'local_government',
			'land_administration',
			'law_enforcement',
		],
		types: [
			'government',
			'government_office',
			'upazila',
			'municipality',
			'ac_land_office',
			'police_station',
		],
	},
	healthcare: {
		categories: ['health', 'healthcare'],
		types: ['hospital', 'healthcare', 'clinic', 'health_complex'],
	},
	education: {
		categories: ['education'],
		types: ['school', 'college', 'madrasa', 'university', 'education'],
	},
};

function groupCondition(group: string): Record<string, unknown> | undefined {
	if (group === 'other') {
		const named = Object.values(INSTITUTION_GROUPS);
		return {
			$nor: [
				{ category: { $in: named.flatMap((g) => g.categories) } },
				{ type: { $in: named.flatMap((g) => g.types) } },
			],
		};
	}
	const definition = INSTITUTION_GROUPS[group];
	if (!definition) return undefined;
	return {
		$or: [
			{ category: { $in: definition.categories } },
			{ type: { $in: definition.types } },
		],
	};
}

export interface CandidatesQuery {
	page: number;
	limit: number;
	search?: string;
}

/**
 * Canonical create contract (matches the admin registry form):
 * slug/category/type/area are optional — the server generates a slug
 * and applies honest defaults (other/government/unknown) instead of
 * rejecting a form that never collects a slug.
 */
const createInstitutionSchema = z
	.object({
		slug: z
			.string()
			.min(2)
			.max(100)
			.regex(/^[a-z0-9-]+$/)
			.optional(),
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

/**
 * Create-from-candidate extras: the candidate's original name/area and
 * the case IDs shown in the queue. When the Admin edits nameBn while
 * creating, the original candidate name (and explicit case IDs) still
 * link the reports that named it. These fields are consumed by the
 * linker and never stored on the institution.
 */
const createInstitutionWithCandidateSchema = createInstitutionSchema
	.extend({
		candidateName: z.string().trim().min(1).max(200).optional(),
		candidateArea: z.string().trim().max(100).optional(),
		candidateCaseIds: z
			.array(z.string().trim().min(1).max(40))
			.max(100)
			.optional(),
	})
	.strict();

function generateInstitutionSlug(nameBn: string, nameEn?: string): string {
	const latin = (nameEn ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
	if (latin.length >= 2) return latin;
	const digest = createHash('sha256')
		.update(nameBn)
		.digest('hex')
		.slice(0, 10);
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

const METRIC_FIELDS =
	'caseId title category status verificationLevel area institutionId institutionName institutionNameUnknown moneyAmount moneyType officialFee publishedAt createdAt serviceName';

/**
 * Live metrics for a set of institutions, grouped in one pass over
 * their published-ever (published + resolved) reports. This is the
 * `metrics` object the frontend InstitutionMetrics type expects —
 * byCategory/byStatus/byVerification, money split requested/paid/
 * unknown with median, evidence/response rates, recent-90 and a
 * 12-month trend — computed server-side over ALL linked reports,
 * never back-filled client-side from the latest 10.
 */
async function loadInstitutionMetrics(
	ids: Array<Types.ObjectId | string>,
): Promise<Map<string, { metrics: ReportMetrics; rows: MetricReportRow[] }>> {
	const result = new Map<
		string,
		{ metrics: ReportMetrics; rows: MetricReportRow[] }
	>();
	if (ids.length === 0) return result;
	const rows = (await Report.find({
		institutionId: { $in: ids },
		status: { $in: [...PUBLIC_REPORT_STATUSES] },
	})
		.select(METRIC_FIELDS)
		.lean()) as MetricReportRow[];
	const reportIds = rows.map((row) => String(row._id));
	const [evidenceSets, responses] = await Promise.all([
		loadEvidenceSets(reportIds),
		loadPublishedResponses(reportIds),
	]);
	const byInstitution = new Map<string, MetricReportRow[]>();
	for (const id of ids) byInstitution.set(String(id), []);
	for (const row of rows) {
		const group = byInstitution.get(String(row.institutionId));
		if (group) group.push(row);
	}
	for (const [id, group] of byInstitution) {
		result.set(id, {
			rows: group,
			metrics: computeReportMetrics(group, {
				evidence: evidenceSets,
				responses,
			}),
		});
	}
	return result;
}

/**
 * List institutions (PUBLIC)
 * Canonical list shape: { success, data: [...], meta: {page,limit,total,totalPages} }
 */
export async function listInstitutions(
	actor: ActorContext,
	query: ListInstitutionsQuery,
): Promise<ServiceResult> {
	const { page, limit, skip } = query;
	const filters: Record<string, unknown> = {};
	// Archived institutions leave the public directory. An Admin may
	// explicitly request them (?status=all|archived) for registry work.
	const requestedStatus = query.status;
	const isAdmin = actor.user?.role === 'Admin';
	if (isAdmin && requestedStatus === 'archived') {
		filters.status = 'archived';
	} else if (!(isAdmin && requestedStatus === 'all')) {
		filters.status = { $ne: 'archived' };
	}

	// Only plain string/list values are accepted — object values such
	// as ?category[$ne]=x are ignored rather than reaching the query.
	// Multi-value filters: ?category=a,b or ?category=a&category=b
	// (also category[]/area[] array style from the frontend).
	const { categories, areas, types, search, group } = query;
	if (categories.length > 0) filters.category = { $in: categories };
	if (areas.length > 0) filters.area = { $in: areas };
	if (types.length > 0) filters.type = { $in: types };
	const andConditions: Record<string, unknown>[] = [];
	if (search) {
		const term = escapeRegExp(search);
		andConditions.push({
			$or: [
				{ nameBn: { $regex: term, $options: 'i' } },
				{ nameEn: { $regex: term, $options: 'i' } },
			],
		});
	}
	if (group) {
		const condition = groupCondition(group);
		if (condition) andConditions.push(condition);
	}
	if (andConditions.length > 0) filters.$and = andConditions;

	const [institutions, total] = await Promise.all([
		Institution.find(filters)
			.sort({ reportCount: -1 })
			.skip(skip)
			.limit(limit)
			.lean(),
		Institution.countDocuments(filters),
	]);

	const [counts, metricsById] = await Promise.all([
		liveInstitutionCounts(institutions.map((i) => i._id)),
		loadInstitutionMetrics(institutions.map((i) => i._id)),
	]);
	return {
		data: institutions.map((inst) => ({
			...inst,
			// Published-only live counts (registry semantics, unchanged).
			reportCount: counts.get(String(inst._id))?.reportCount ?? 0,
			verifiedReportCount:
				counts.get(String(inst._id))?.verifiedReportCount ?? 0,
			// Published-ever metrics; metrics.totalReports may exceed
			// reportCount by the resolved reports in byStatus.
			metrics: metricsById.get(String(inst._id))?.metrics,
		})),
		meta: paginationMeta(page, limit, total),
	};
}

/**
 * Get institution by slug (PUBLIC)
 */
export async function getInstitutionBySlug(
	actor: ActorContext,
	slug: string,
): Promise<ServiceResult> {
	if (!/^[a-z0-9-]{2,100}$/.test(slug)) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রতিষ্ঠান পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}

	const isAdmin = actor.user?.role === 'Admin';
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

	// Related published-ever reports (published + resolved, so a
	// resolved report stays on the institution's record).
	const [reports, counts, metricsById] = await Promise.all([
		Report.find({
			institutionId: institution._id,
			status: { $in: [...PUBLIC_REPORT_STATUSES] },
		})
			.sort({ publishedAt: -1 })
			.limit(10)
			.select(
				'caseId title summary category status area institutionId institutionName incidentDate verificationLevel publishedAt updatedAt moneyAmount moneyType officialFee',
			)
			.lean(),
		liveInstitutionCounts([institution._id]),
		loadInstitutionMetrics([institution._id]),
	]);
	const loaded = metricsById.get(String(institution._id));
	const metrics = loaded?.metrics;
	const metricRows = loaded?.rows ?? [];
	const reportById = new Map(metricRows.map((row) => [String(row._id), row]));

	// Published right-to-reply responses for this institution: linked
	// directly by institutionId, or attached to one of its public
	// reports (older responses may carry no institutionId). Hidden
	// responses and contact details never leave through here.
	const responseFilter = {
		status: 'published',
		$or: [
			{ institutionId: institution._id },
			{ reportId: { $in: metricRows.map((row) => row._id) } },
		],
	};
	const RESPONSE_LIMIT = 20;
	const [responseRows, responseTotal, verifiedResponseTotal, badgeCounts] =
		await Promise.all([
			InstitutionResponse.find(responseFilter)
				.sort({ respondedAt: -1 })
				.limit(RESPONSE_LIMIT)
				.lean(),
			InstitutionResponse.countDocuments(responseFilter),
			InstitutionResponse.countDocuments({
				...responseFilter,
				verified: true,
			}),
			loadEvidenceResponseCounts(reports.map((r) => r._id)),
		]);
	const responses = responseRows.map((row) => {
		const report = reportById.get(String(row.reportId));
		return {
			...transformInstitutionResponse(row as InstitutionResponseLike),
			institutionId: String(institution._id),
			institutionSlug: institution.slug,
			institutionName: institution.nameBn,
			reportCaseId: report?.caseId,
			reportSlug: report?.caseId,
			reportTitle: report?.title,
		};
	});
	// metrics.responses.count is the institution's full published
	// response total; reportsAnswered/rate stay scoped to its public
	// reports (the honest denominator).
	if (metrics) {
		metrics.responses = {
			...metrics.responses,
			count: responseTotal,
			verifiedCount: verifiedResponseTotal,
			latestAt:
				responseRows.length > 0
					? new Date(responseRows[0].respondedAt).toISOString()
					: metrics.responses.latestAt,
		};
	}

	return {
		data: {
			...institution,
			reportCount: counts.get(String(institution._id))?.reportCount ?? 0,
			verifiedReportCount:
				counts.get(String(institution._id))?.verifiedReportCount ?? 0,
			metrics,
			responses,
			responsesMeta: {
				total: responseTotal,
				returned: responses.length,
				limit: RESPONSE_LIMIT,
			},
			recentReports: reports.map((r) => ({
				...r,
				id: String(r._id),
				slug: r.caseId,
				evidenceCount:
					badgeCounts.get(String(r._id))?.evidenceCount ?? 0,
				publicEvidenceCount:
					badgeCounts.get(String(r._id))?.publicEvidenceCount ?? 0,
				responseCount:
					badgeCounts.get(String(r._id))?.responseCount ?? 0,
			})),
		},
	};
}

/**
 * Create institution (ADMIN only)
 */
export async function createInstitution(
	actor: ActorContext,
	body: unknown,
): Promise<ServiceResult> {
	const result = createInstitutionWithCandidateSchema.safeParse(body);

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

	const {
		candidateName,
		candidateArea,
		candidateCaseIds,
		...institutionData
	} = result.data;
	const institution = await Institution.create({
		...institutionData,
		slug,
	});

	// Creating from a candidate must join the reports that named it —
	// otherwise the candidate vanishes (name now matches the registry)
	// while its reports stay unlinked and invisible in the metrics.
	// Link by every name the reports may carry (nameBn, nameEn and the
	// original candidate name when the Admin edited it), scoped to the
	// candidate area when given, plus any explicit candidate case IDs.
	const linkNames = [
		...new Set(
			[institution.nameBn, institution.nameEn, candidateName]
				.map((name) => name?.trim())
				.filter((name): name is string => Boolean(name)),
		),
	];
	const linked = new Set<string>();
	for (const name of linkNames) {
		for (const caseId of await linkUnlinkedReportsByName({
			name,
			area: candidateArea,
			institutionId: institution._id,
		})) {
			linked.add(caseId);
		}
	}
	if (candidateCaseIds && candidateCaseIds.length > 0) {
		const rows = await Report.find({
			caseId: { $in: candidateCaseIds },
			$or: [
				{ institutionId: { $exists: false } },
				{ institutionId: null },
			],
		})
			.select('_id caseId')
			.lean();
		if (rows.length > 0) {
			await Report.updateMany(
				{ _id: { $in: rows.map((row) => row._id) } },
				{ $set: { institutionId: institution._id } },
			);
			await recomputeInstitutionCounts(institution._id);
			for (const row of rows) linked.add(row.caseId);
		}
	}
	const linkedCaseIds = [...linked];

	await writeAuditLog({
		userId: actor.user!.id,
		action: 'institution:create',
		targetType: 'institution',
		targetId: institution._id.toString(),
		details: {
			slug: institution.slug,
			nameBn: institution.nameBn,
			candidateName: candidateName ?? null,
			linkedReports: linkedCaseIds.length,
			linkedCaseIds: linkedCaseIds.slice(0, 20),
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			...institution.toObject(),
			linkedReportCount: linkedCaseIds.length,
			linkedCaseIds: linkedCaseIds.slice(0, 100),
		},
		message:
			linkedCaseIds.length > 0
				? `প্রতিষ্ঠান যোগ হয়েছে এবং ${linkedCaseIds.length}টি রিপোর্ট যুক্ত হয়েছে।`
				: undefined,
	};
}

/**
 * Update institution (ADMIN only)
 */
export async function updateInstitution(
	actor: ActorContext,
	idOrSlug: string,
	body: unknown,
): Promise<ServiceResult> {
	// Accept ObjectId or slug (registry UIs have held both).
	const rawId = idOrSlug;
	const resolved = Types.ObjectId.isValid(rawId)
		? rawId
		: (
				await Institution.findOne({ slug: rawId }).select('_id').lean()
			)?._id?.toString();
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
		.safeParse(body);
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
		userId: actor.user!.id,
		action: 'institution:update',
		targetType: 'institution',
		targetId: institution._id.toString(),
		details: updateData,
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: institution,
	};
}

/**
 * Delete institution (ADMIN only)
 */
export async function deleteInstitution(
	actor: ActorContext,
	idOrSlug: string,
): Promise<ServiceResult> {
	const rawId = idOrSlug;
	const resolved = Types.ObjectId.isValid(rawId)
		? rawId
		: (
				await Institution.findOne({ slug: rawId }).select('_id').lean()
			)?._id?.toString();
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
		userId: actor.user!.id,
		action: 'institution:delete',
		targetType: 'institution',
		targetId: String(id),
		details: { slug: institution.slug, nameBn: institution.nameBn },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: null,
		message: 'প্রতিষ্ঠান মুছে ফেলা হয়েছে।',
	};
}

/**
 * Institution candidates (ADMIN only: institution:write).
 * Unmatched institution names from reports, for registry curation.
 * Shape: { success, data: [{name, area, reportCount, caseIds, latestAt}], meta }
 */
export async function listInstitutionCandidates(
	query: CandidatesQuery,
): Promise<ServiceResult> {
	const { page, limit } = query;
	const search = query.search;
	const existing = await Institution.find()
		.select('nameBn nameEn')
		.limit(10000)
		.lean();
	const result = await institutionCandidates({
		search,
		page,
		limit,
		excludeNames: existing.flatMap((i) => [i.nameBn, i.nameEn ?? '']),
	});
	return result;
}

/**
 * Institution mentions (PUBLIC, published reports only).
 * Same row shape as candidates; no unpublished data can appear here.
 */
export async function listInstitutionMentions(
	query: CandidatesQuery,
): Promise<ServiceResult> {
	const { page, limit } = query;
	const search = query.search;
	const result = await institutionMentions({ search, page, limit });
	return result;
}

/**
 * Link every still-unlinked report carrying this candidate name (and, when
 * given, this area — candidates are grouped name+area, so a same-named
 * office in another union is a different decision) to an institution.
 * Returns the linked case IDs. Original free-text name is kept on the
 * report as evidence; only institutionId is set.
 */
async function linkUnlinkedReportsByName(input: {
	name: string;
	area?: string;
	institutionId: Types.ObjectId;
}): Promise<string[]> {
	const pattern = `^\\s*${escapeRegExp(input.name.trim()).replace(/\s+/g, '\\s+')}\\s*$`;
	const rows = await Report.find({
		$or: [{ institutionId: { $exists: false } }, { institutionId: null }],
		institutionNameUnknown: { $ne: true },
		institutionName: { $regex: pattern, $options: 'i' },
	})
		.select('_id caseId institutionName area')
		.limit(5000)
		.lean();
	const wantedName = normaliseName(input.name);
	const wantedArea = input.area?.trim() ? normaliseName(input.area) : undefined;
	const matched = rows.filter(
		(r) =>
			normaliseName(r.institutionName) === wantedName &&
			(wantedArea === undefined || normaliseName(r.area) === wantedArea),
	);
	if (matched.length > 0) {
		await Report.updateMany(
			{ _id: { $in: matched.map((r) => r._id) } },
			{ $set: { institutionId: input.institutionId } },
		);
		await recomputeInstitutionCounts(input.institutionId);
	}
	return matched.map((r) => r.caseId);
}

const candidateLinkSchema = z
	.object({
		name: z.string().trim().min(1).max(200),
		area: z.string().trim().max(100).optional(),
		institutionId: z.string().trim().min(1).max(100),
	})
	.strict();

/** POST /institutions/candidates/link (Admin) — merge candidate into existing. */
export async function linkInstitutionCandidate(
	actor: ActorContext,
	body: unknown,
): Promise<ServiceResult> {
	const parsed = candidateLinkSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const { name, area, institutionId } = parsed.data;
	const institution = Types.ObjectId.isValid(institutionId)
		? await Institution.findById(institutionId)
		: await Institution.findOne({ slug: institutionId.toLowerCase() });
	if (!institution) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'বেছে নেওয়া প্রতিষ্ঠানটি পাওয়া যায়নি।',
			true,
			true,
			'INSTITUTION_NOT_FOUND',
		);
	}
	const caseIds = await linkUnlinkedReportsByName({
		name,
		area,
		institutionId: institution._id,
	});
	await writeAuditLog({
		userId: actor.user!.id,
		action: 'institution:candidate_link',
		targetType: 'institution',
		targetId: institution._id.toString(),
		details: {
			candidateName: name,
			area: area ?? null,
			nameBn: institution.nameBn,
			slug: institution.slug,
			linkedReports: caseIds.length,
			caseIds: caseIds.slice(0, 20),
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});
	return {
		data: {
			institutionId: institution._id.toString(),
			institutionName: institution.nameBn,
			linkedReports: caseIds.length,
			caseIds: caseIds.slice(0, 20),
		},
		message:
			caseIds.length > 0
				? `${caseIds.length}টি রিপোর্ট প্রতিষ্ঠানটির সঙ্গে যুক্ত হয়েছে।`
				: 'এই নামে যুক্ত করার মতো অসংযুক্ত রিপোর্ট পাওয়া যায়নি।',
	};
}

const candidateDismissSchema = z
	.object({
		name: z.string().trim().min(1).max(200),
		area: z.string().trim().max(100).optional(),
		reason: z.string().trim().max(500).optional(),
	})
	.strict();

/** POST /institutions/candidates/dismiss (Admin) — junk name leaves queue. */
export async function dismissInstitutionCandidate(
	actor: ActorContext,
	body: unknown,
): Promise<ServiceResult> {
	const parsed = candidateDismissSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const result = await dismissCandidate({
		kind: 'institution',
		name: parsed.data.name,
		extra: parsed.data.area,
		reason: parsed.data.reason,
		dismissedBy: actor.user!.id,
	});
	await writeAuditLog({
		userId: actor.user!.id,
		action: 'institution:candidate_dismiss',
		targetType: 'institution',
		targetId: actor.user!.id,
		details: {
			candidateName: parsed.data.name,
			area: parsed.data.area ?? null,
			reason: parsed.data.reason ?? null,
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});
	return { data: result, message: 'candidate নামটি বাতিল করা হয়েছে।' };
}

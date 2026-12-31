import { Types, Error as MongooseError } from 'mongoose';
import { z } from 'zod';
import User from '@/modules/users/user.model';
import Evidence from '@/modules/evidence/evidence.model';
import {
	ACTIVE_REPORT_STATUSES,
	TERMINAL_REPORT_STATUSES,
	assertDecisionAllowed,
	assertReviewAccess,
	canViewInternal,
	moderatorReadScope,
} from '@/modules/reports/moderationPolicy';
import Report, { type ReportStatus } from '@/modules/reports/report.model';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { AuthUser } from '@/modules/auth/auth.middleware';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import { detectPii, summarisePii } from '@/shared/lib/piiDetection';
import { type CreateReportInput } from '@/modules/reports/report.validation';
import { officeNameBn } from '@/shared/lib/officeNameBn';
import { caseIdLookupValues } from '@/shared/lib/caseId';
import { getNextRoundRobinModerator } from '@/modules/reports/moderatorAssignment';
import { generateSecretToken, hashSecretToken } from '@/shared/lib/secretToken';
import {
	resolveInstitutionId,
	recomputeInstitutionCounts,
} from '@/modules/institutions/institutionLink.service';
import { recomputePersonCountsForAccusedName } from '@/modules/people/personLink.service';
import { nextCaseId } from '@/modules/reports/caseId.service';
import { writeAuditLog } from '@/modules/admin/audit.service';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import Institution from '@/modules/institutions/institution.model';
import {
	transformInstitutionResponse,
	type InstitutionResponseLike,
} from '@/modules/institutions/institutionResponse.service';
import { buildTimeline, recordStatusEvent } from '@/modules/reports/timeline';
import {
	notifyAdminNewReport,
	notifyReportStatusChange,
} from '@/modules/notifications/mail.service';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';
import {
	REPORTER_MESSAGE_BODY_MAX,
	REPORTER_MESSAGE_MAX,
	transformReporterMessages,
	type ReporterMessageLike,
} from '@/modules/reports/reporterMessages';

/** List query for GET /reports (controller parses raw query params). */
export interface ListReportsQuery {
	page: number;
	limit: number;
	skip: number;
	status: string[];
	view?: string;
	assignment?: string;
	category: string[];
	area: string[];
	verificationLevel: string[];
	flaggedOnly: boolean;
	search?: string;
	/** Institution slug, ObjectId, or exact institution name. */
	institution?: string;
	/** newest (default) | oldest | most_evidence */
	sort?: string;
}

const ALL_STATUSES: ReportStatus[] = [
	'received',
	'submitted',
	'needs_info',
	'under_review',
	'awaiting_redaction',
	'published',
	'rejected',
	'archived',
	'removed',
	'resolved',
];

const CATEGORIES = [
	'bribery',
	'extortion',
	'service_denial',
	'harassment',
	'abuse_of_power',
	'procurement_irregularity',
	'fraud',
	'other',
];

const VERIFICATION_LEVELS = [
	'unverified',
	'evidence_attached',
	'corroborated',
	'official_record',
];

function notFound(): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.NOT_FOUND,
		'নথি পাওয়া যায়নি।',
		true,
		true,
		'NOT_FOUND',
	);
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

interface ReportLike {
	_id: unknown;
	caseId?: string;
	title?: string;
	summary?: string;
	institutionName?: string;
	institutionNameUnknown?: boolean;
	institutionId?:
		| { _id?: unknown; nameBn?: string; slug?: string; category?: string }
		| Types.ObjectId
		| string;
	category?: string;
	area?: string;
	officeName?: string;
	incidentDate?: Date;
	incidentDatePrecision?: string;
	narrative?: string;
	rawNarrative?: string;
	moneyAmount?: number;
	moneyType?: string;
	officialFee?: number;
	accusedName?: string;
	accusedDesignation?: string;
	serviceName?: string;
	referenceNumber?: string;
	enableAnonymousInbox?: boolean;
	status?: string;
	verificationLevel?: string;
	publishedAt?: Date;
	reviewedBy?: unknown;
	assignedTo?: { _id?: unknown; name?: string } | Types.ObjectId | string;
	moderatorNote?: string;
	moderatorNotes?: Array<{
		_id?: unknown;
		author?: { name?: string } | Types.ObjectId | string;
		body: string;
		at: Date;
	}>;
	reporterMessages?: ReporterMessageLike[];
	/** Verified redacted_public evidence with a real derivative. */
	publicEvidenceCount?: number;
	redactionNotes?: string;
	piiFindings?: string[];
	consent?: unknown;
	statusHistory?: Array<{
		status: string;
		note?: string;
		source?: string;
		at?: Date;
		_id?: unknown;
	}>;
	createdAt?: Date;
	updatedAt?: Date;
}

function assignedIdOf(report: ReportLike): string | undefined {
	const assigned = report.assignedTo;
	if (!assigned) return undefined;
	if (typeof assigned === 'object' && '_id' in assigned && assigned._id) {
		return String(assigned._id);
	}
	return String(assigned);
}

/**
 * Whitelist transform — the ONLY way report data leaves the API.
 * Public fields are always present; internal fields (raw narrative,
 * moderator notes, PII findings, consent record, assignment, and the
 * submitted accused name/designation, service name and reference
 * number) are added only for Admin / assigned-or-unassigned
 * Moderator. Accused identity reaches the public ONLY through the
 * moderator-approved people registry, never via a report payload.
 * Secret token hash is never selected and never serialised.
 */
function transformReport(
	report: ReportLike,
	options: {
		responses?: unknown[];
		internal?: boolean;
	} = {},
): Record<string, unknown> {
	const institution =
		report.institutionId &&
		typeof report.institutionId === 'object' &&
		'nameBn' in report.institutionId
			? report.institutionId
			: undefined;
	const institutionData = {
		id: institution?._id ? String(institution._id) : '',
		nameBn:
			institution?.nameBn || report.institutionName || 'অজানা প্রতিষ্ঠান',
		slug: institution?.slug || '',
		...(institution?.category ? { category: institution.category } : {}),
	};

	const title =
		report.title?.trim() ||
		(report.narrative ? report.narrative.slice(0, 75).trim() : '') ||
		`${institutionData.nameBn}-এ অনিয়মের অভিযোগ`;
	const summary =
		report.summary?.trim() ||
		(report.narrative
			? report.narrative.length > 140
				? `${report.narrative.slice(0, 140).trim()}...`
				: report.narrative
			: '');

	const base: Record<string, unknown> = {
		id: String(report._id),
		publicId: report.caseId || '',
		slug: report.caseId || String(report._id),
		caseId: report.caseId || '',
		title,
		summary,
		narrative: report.narrative || '',
		category: report.category || 'other',
		status: report.status || 'received',
		verificationLevel: report.verificationLevel || 'unverified',
		institution: institutionData,
		institutionName: report.institutionName || institutionData.nameBn,
		institutionNameUnknown: Boolean(report.institutionNameUnknown),
		area: report.area || '',
		officeName: officeNameBn(report.officeName),
		location: {
			area: report.area || '',
			officeName: officeNameBn(report.officeName),
		},
		incidentDate: {
			from: report.incidentDate
				? new Date(report.incidentDate).toISOString()
				: '',
			precision: report.incidentDatePrecision || 'exact',
		},
		incidentDatePrecision: report.incidentDatePrecision || 'exact',
		money:
			report.moneyAmount != null
				? {
						amount: report.moneyAmount,
						currency: 'BDT',
						type: report.moneyType || 'unknown',
						officialFee: report.officialFee,
					}
				: undefined,
		moneyAmount: report.moneyAmount,
		moneyType: report.moneyType,
		officialFee: report.officialFee,
		enableAnonymousInbox: Boolean(report.enableAnonymousInbox),
		evidence: [],
		/** Count only; list rows never embed evidence files. */
		publicEvidenceCount: report.publicEvidenceCount ?? 0,
		responses: options.responses ?? [],
		timeline: buildTimeline(
			{
				status: report.status || 'received',
				createdAt: report.createdAt,
				publishedAt: report.publishedAt,
				statusHistory: report.statusHistory,
			},
			options.internal ? 'track' : 'public',
		),
		submittedAt: report.createdAt
			? new Date(report.createdAt).toISOString()
			: new Date().toISOString(),
		createdAt: report.createdAt
			? new Date(report.createdAt).toISOString()
			: undefined,
		publishedAt: report.publishedAt
			? new Date(report.publishedAt).toISOString()
			: '',
		updatedAt: report.updatedAt
			? new Date(report.updatedAt).toISOString()
			: new Date().toISOString(),
	};

	if (!options.internal) return base;

	const assigned = report.assignedTo;
	return {
		...base,
		accusedName: report.accusedName,
		accusedDesignation: report.accusedDesignation,
		serviceName: report.serviceName,
		referenceNumber: report.referenceNumber,
		rawNarrative: report.rawNarrative || report.narrative || '',
		assignedTo: assigned
			? {
					id: assignedIdOf(report),
					name:
						typeof assigned === 'object' && 'name' in assigned
							? assigned.name || 'মডারেটর'
							: 'মডারেটর',
				}
			: undefined,
		moderatorNote: report.moderatorNote,
		moderatorNotes: (report.moderatorNotes || []).map((note, index) => ({
			id: String(note._id || index),
			author:
				note.author &&
				typeof note.author === 'object' &&
				'name' in note.author
					? note.author.name || 'মডারেটর'
					: 'মডারেটর',
			body: note.body,
			at: note.at,
		})),
		// Reporter-facing inbox thread (staff view of the same messages
		// the token holder sees on /track). Internal notes stay above.
		reporterMessages: transformReporterMessages(report.reporterMessages),
		messages: transformReporterMessages(report.reporterMessages),
		redactionNotes: report.redactionNotes,
		piiFindings: report.piiFindings || [],
		consent: report.consent,
		reviewedBy: report.reviewedBy ? String(report.reviewedBy) : undefined,
		statusHistory: report.statusHistory || [],
		accused:
			report.accusedName || report.accusedDesignation
				? [
						{
							nameSubmitted: report.accusedName,
							designationSubmitted: report.accusedDesignation,
						},
					]
				: [],
	};
}

function internalFor(report: ReportLike, user: AuthUser | undefined): boolean {
	return canViewInternal(
		{
			status: report.status || '',
			assignedTo: assignedIdOf(report)
				? { toString: () => assignedIdOf(report) as string }
				: null,
		},
		user,
	);
}

/**
 * Create new report (PUBLIC endpoint, consent mandatory).
 */
export async function createReport(
	data: CreateReportInput,
): Promise<ServiceResult> {
	const piiSummary = summarisePii(
		[
			data.title,
			data.institutionName,
			data.officeName,
			data.narrative,
			data.accusedName,
			data.accusedDesignation,
			data.serviceName,
			data.referenceNumber,
		].flatMap((field) => detectPii(field)),
	);

	const secretToken = generateSecretToken();
	const autoAssignedModerator = await getNextRoundRobinModerator();
	const institutionId = await resolveInstitutionId({
		institutionId: data.institutionId,
		institutionSlug: data.institutionSlug,
		institutionName: data.institutionName,
		institutionNameUnknown: data.institutionNameUnknown,
	});

	const {
		institutionId: _institutionId,
		institutionSlug: _institutionSlug,
		institutionGroup: _institutionGroup,
		truthAcknowledged,
		policyAcknowledged,
		policyVersion,
		contactReason: _contactReason,
		...reportData
	} = data;
	void _institutionId;
	void _institutionSlug;
	void _institutionGroup;
	void _contactReason;

	// Atomic caseId allocation with unique-index retry as a backstop
	// (e.g. a legacy row already holds the allocated number).
	let report: InstanceType<typeof Report> | undefined;
	let lastError: unknown;
	for (let attempt = 0; attempt < 5 && !report; attempt += 1) {
		const caseId = await nextCaseId();
		try {
			report = await Report.create({
				...reportData,
				institutionName: data.institutionNameUnknown
					? data.institutionName || 'অজানা প্রতিষ্ঠান'
					: data.institutionName,
				institutionId,
				caseId,
				secretTokenHash: hashSecretToken(secretToken),
				officeName: officeNameBn(data.officeName),
				incidentDate: new Date(data.incidentDate),
				piiFindings: piiSummary,
				consent: {
					truthAcknowledged,
					policyAcknowledged,
					policyVersion,
					acknowledgedAt: new Date(),
				},
				status: 'received',
				verificationLevel: 'unverified',
				assignedTo: autoAssignedModerator?.id || undefined,
				statusHistory: [
					{
						status: 'received',
						note: 'অভিযোগ নথিভুক্ত হয়েছে',
						source: 'submit',
						at: new Date(),
					},
				],
			});
		} catch (err) {
			lastError = err;
			if ((err as { code?: number }).code !== 11000) throw err;
		}
	}
	if (!report) throw lastError;

	const notification = await notifyAdminNewReport({
		caseId: report.caseId,
		category: report.category,
		area: report.area,
	});

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			caseId: report.caseId,
			id: report._id.toString(),
			/** Returned exactly once; only its SHA-256 hash is stored. */
			secretToken,
			notification: notification.status,
			message:
				'রিপোর্ট সফলভাবে জমা হয়েছে। রিভিউ করার পর প্রকাশ করা হবে।',
		},
	};
}

/**
 * Attach `publicEvidenceCount` to a page of reports in ONE aggregate.
 * Definition matches the public detail surface exactly: verified +
 * redacted_public + a metadata-stripped derivative actually exists.
 * Private/unverified evidence is never counted publicly.
 */
async function attachPublicEvidenceCounts(
	reports: ReportLike[],
): Promise<void> {
	if (reports.length === 0) return;
	const ids = reports.map((report) => report._id);
	const rows = await Evidence.aggregate([
		{
			$match: {
				reportId: { $in: ids },
				visibility: 'redacted_public',
				verified: true,
				redactedStorageKey: { $exists: true, $nin: [null, ''] },
			},
		},
		{ $group: { _id: '$reportId', count: { $sum: 1 } } },
	]);
	const byReport = new Map(
		rows.map((row: { _id: unknown; count: number }) => [
			String(row._id),
			row.count,
		]),
	);
	for (const report of reports) {
		report.publicEvidenceCount = byReport.get(String(report._id)) ?? 0;
	}
}

/**
 * List reports.
 * Public: published only. Admin: all. Moderator: assigned + unassigned
 * + published (never another moderator's unpublished reports).
 */
export async function listReports(
	actor: ActorContext,
	query: ListReportsQuery,
): Promise<ServiceResult> {
	const user = actor.user;
	const isStaff = Boolean(user);
	const { page, limit, skip } = query;

	const filters: Record<string, unknown> = {};
	const andConditions: Record<string, unknown>[] = [];

	if (!user) {
		filters.status = 'published';
	} else {
		if (user.role === 'Moderator') {
			andConditions.push(moderatorReadScope(user));
		}
		const statusList = [...query.status].filter((status) =>
			(ALL_STATUSES as string[]).includes(status),
		);
		if (statusList.includes('under_review')) {
			statusList.push('awaiting_redaction');
		}
		if (
			statusList.includes('submitted') &&
			!statusList.includes('received')
		) {
			statusList.push('received');
		}
		if (
			statusList.includes('received') &&
			!statusList.includes('submitted')
		) {
			statusList.push('submitted');
		}
		if (statusList.length > 0) {
			filters.status = { $in: [...new Set(statusList)] };
		}

		const view = query.view;
		if (view === 'completed') {
			andConditions.push({
				status: {
					$in: [
						'published',
						'resolved',
						'rejected',
						'removed',
						'archived',
					],
				},
			});
		} else if (view === 'queue' || view === 'active') {
			andConditions.push({
				status: { $in: ACTIVE_REPORT_STATUSES },
				publishedAt: null,
			});
		}
		const assignment = query.assignment;
		if (assignment === 'mine') filters.assignedTo = user.id;
		if (assignment === 'unassigned') filters.assignedTo = null;
	}

	const categoryList = query.category.filter((c) => CATEGORIES.includes(c));
	if (categoryList.length > 0) filters.category = { $in: categoryList };

	const areaList = query.area;
	if (areaList.length > 0) filters.area = { $in: areaList };

	const verificationList = query.verificationLevel.filter((v) =>
		VERIFICATION_LEVELS.includes(v),
	);
	if (verificationList.length > 0) {
		filters.verificationLevel = { $in: verificationList };
	}

	if (isStaff && query.flaggedOnly) {
		filters['piiFindings.0'] = { $exists: true };
	}

	const search = query.search;
	if (search) {
		const term = escapeRegExp(search);
		andConditions.push({
			$or: [
				{ caseId: { $regex: term, $options: 'i' } },
				{ title: { $regex: term, $options: 'i' } },
				{ narrative: { $regex: term, $options: 'i' } },
				{ institutionName: { $regex: term, $options: 'i' } },
				{ officeName: { $regex: term, $options: 'i' } },
			],
		});
	}
	if (query.institution) {
		// Accept an institution slug or ObjectId (what the frontend
		// sends) and fall back to an exact institution-name match, so
		// reports submitted before linking still appear.
		const institutionRef = query.institution.trim();
		const institution = Types.ObjectId.isValid(institutionRef)
			? await Institution.findById(institutionRef)
					.select('_id nameBn')
					.lean()
			: await Institution.findOne({ slug: institutionRef })
					.select('_id nameBn')
					.lean();
		const nameMatch = {
			institutionName: {
				$regex: `^${escapeRegExp(institution?.nameBn ?? institutionRef)}$`,
				$options: 'i',
			},
		};
		andConditions.push(
			institution
				? { $or: [{ institutionId: institution._id }, nameMatch] }
				: nameMatch,
		);
	}
	if (andConditions.length > 0) filters.$and = andConditions;

	let reports: unknown[];
	let total: number;
	if (query.sort === 'most_evidence') {
		// Rank by attached-evidence count (ties: newest first). The
		// count is computed server-side over the whole filtered set,
		// not just the current page.
		const [facet] = await Report.aggregate([
			{ $match: filters },
			{
				$lookup: {
					from: 'evidences',
					localField: '_id',
					foreignField: 'reportId',
					as: 'evidenceRows',
					pipeline: [{ $project: { _id: 1 } }],
				},
			},
			{ $addFields: { evidenceCount: { $size: '$evidenceRows' } } },
			{ $sort: { evidenceCount: -1, createdAt: -1, _id: -1 } },
			{
				$facet: {
					data: [
						{ $skip: skip },
						{ $limit: limit },
						{ $project: { evidenceRows: 0 } },
					],
					total: [{ $count: 'count' }],
				},
			},
		]);
		reports = (facet?.data ?? []) as unknown[];
		total = (facet?.total?.[0]?.count as number | undefined) ?? 0;
		await Report.populate(reports, [
			{ path: 'institutionId', select: 'slug nameBn category' },
			...(isStaff ? [{ path: 'assignedTo', select: 'name' }] : []),
		]);
	} else {
		const sortDirection = query.sort === 'oldest' ? 1 : -1;
		[reports, total] = await Promise.all([
			Report.find(filters)
				.populate('institutionId', 'slug nameBn category')
				.populate(
					isStaff ? [{ path: 'assignedTo', select: 'name' }] : [],
				)
				.sort({ createdAt: sortDirection, _id: sortDirection })
				.skip(skip)
				.limit(limit)
				.lean(),
			Report.countDocuments(filters),
		]);
	}

	await attachPublicEvidenceCounts(reports as ReportLike[]);
	return {
		data: reports.map((report) =>
			transformReport(report as ReportLike, {
				internal: internalFor(report as ReportLike, user),
			}),
		),
		meta: paginationMeta(page, limit, total),
	};
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

async function getReportDetail(
	actor: ActorContext,
	identifier: string,
): Promise<ServiceResult> {
	const user = actor.user;
	const id = safeDecode(identifier).trim();
	if (!id || id.length > 60) throw notFound();

	const identity: Record<string, unknown> = Types.ObjectId.isValid(id)
		? { $or: [{ _id: id }, { caseId: { $in: caseIdLookupValues(id) } }] }
		: { caseId: { $in: caseIdLookupValues(id) } };

	const scope: Record<string, unknown> = !user
		? { status: 'published' }
		: user.role === 'Moderator'
			? moderatorReadScope(user)
			: {};

	// $and, not spread: both identity and moderator scope use $or, and a
	// spread would let the scope silently overwrite the identity filter.
	const report = await Report.findOne(
		Object.keys(scope).length > 0 ? { $and: [identity, scope] } : identity,
	)
		.populate('institutionId', 'slug nameBn category')
		.populate(
			user
				? [
						{ path: 'assignedTo', select: 'name' },
						{ path: 'moderatorNotes.author', select: 'name' },
					]
				: [],
		)
		.select(user ? '+rawNarrative' : '')
		.lean();
	if (!report) throw notFound();

	const reportLike = report as ReportLike;
	const internal = internalFor(reportLike, user);
	const canSeePrivateResponse =
		user?.role === 'Admin' ||
		(user?.role === 'Moderator' && assignedIdOf(reportLike) === user.id);

	const responseRows = await InstitutionResponse.find({
		reportId: report._id,
		...(internal ? {} : { status: 'published' }),
	})
		.select(canSeePrivateResponse ? '+contactEmail' : '')
		.sort({ respondedAt: 1 })
		.limit(50)
		.lean();

	const transformed = transformReport(reportLike, {
		internal,
		responses: responseRows.map((row) =>
			transformInstitutionResponse(row as InstitutionResponseLike, {
				staff: internal,
				includeContactEmail: canSeePrivateResponse,
			}),
		),
	});

	await attachPublicEvidenceCounts([reportLike]);
	transformed.publicEvidenceCount = reportLike.publicEvidenceCount ?? 0;
	if (internal) {
		const evidence = await Evidence.find({ reportId: report._id })
			.sort({ createdAt: -1 })
			.limit(Constants.EVIDENCE.MAX_PER_REPORT)
			.lean();
		transformed.evidence = evidence.map((item) => ({
			id: String(item._id),
			title: item.originalFilename || 'সংযুক্ত প্রমাণ',
			type: item.type,
			visibility: item.visibility ?? 'private',
			verified: item.verified,
			hasRedactedCopy: Boolean(item.redactedStorageKey),
			reviewPath: `/api/evidence/${String(item._id)}/download`,
			// A public path exists only when a real metadata-stripped
			// derivative exists — the flag alone is not enough.
			...(item.visibility === 'redacted_public' && item.redactedStorageKey
				? { publicPath: `/api/evidence/${String(item._id)}/download` }
				: {}),
			detail: `${Math.ceil(item.fileSize / 1024)} KB`,
		}));
	} else if (['published', 'resolved'].includes(report.status)) {
		// Public surface: only evidence a moderator explicitly verified,
		// marked redacted_public AND for which a metadata-stripped
		// derivative actually exists (the public download serves only
		// that copy, never the original). Original filenames (which can
		// carry PII) are never exposed; a generic title is used instead.
		const evidence = await Evidence.find({
			reportId: report._id,
			visibility: 'redacted_public',
			verified: true,
			redactedStorageKey: { $exists: true, $nin: [null, ''] },
		})
			.sort({ createdAt: -1 })
			.limit(Constants.EVIDENCE.MAX_PER_REPORT)
			.lean();
		transformed.evidence = evidence.map((item) => ({
			id: String(item._id),
			title: 'সংযুক্ত প্রমাণ',
			type: item.type,
			visibility: 'redacted_public',
			verified: true,
			publicPath: `/api/evidence/${String(item._id)}/download`,
			detail: `${Math.ceil((item.redactedFileSize ?? item.fileSize) / 1024)} KB`,
		}));
	}

	return { data: transformed };
}

/** GET /reports/case/:caseId — optionalAuth gives staff their scoped view. */
export async function getReportByCaseId(
	actor: ActorContext,
	caseId: string,
): Promise<ServiceResult> {
	return getReportDetail(actor, caseId);
}

/** GET /reports/:id — id or caseId (slug), same scope rules. */
export async function getReportById(
	actor: ActorContext,
	id: string,
): Promise<ServiceResult> {
	return getReportDetail(actor, id);
}

const updateStatusSchema = z
	.object({
		status: z
			.enum([
				'under_review',
				'needs_info',
				'awaiting_redaction',
				'published',
				'rejected',
				'archived',
				'removed',
				'resolved',
			])
			.optional(),
		decision: z
			.enum([
				'publish',
				'request_info',
				'await_redaction',
				'under_review',
				'reject',
				'remove',
				'archive',
				'resolve',
			])
			.optional(),
		verificationLevel: z
			.enum([
				'unverified',
				'evidence_attached',
				'corroborated',
				'official_record',
			])
			.optional(),
		publicTitle: z.string().trim().max(200).optional(),
		title: z.string().trim().max(200).optional(),
		publicSummary: z.string().trim().max(1000).optional(),
		summary: z.string().trim().max(1000).optional(),
		publicNarrative: z.string().trim().max(20000).optional(),
		redactionNotes: z.string().trim().max(2000).optional(),
		moderatorNote: z.string().trim().max(2000).optional(),
		/**
		 * Reporter-facing message delivered to the secret-token inbox.
		 * Required for needs_info/rejected/removed so the reporter
		 * always learns what is needed / why. Distinct from the
		 * internal moderatorNote, which is never sent to them.
		 */
		reporterMessage: z
			.string()
			.trim()
			.min(1)
			.max(REPORTER_MESSAGE_BODY_MAX)
			.optional(),
		expectedUpdatedAt: z.string().datetime().optional(),
		/**
		 * Moderator attestation that the public text was checked for
		 * personal data. Mandatory for publish (enforced below, also when
		 * an Admin PII override is used) and recorded in the audit log.
		 */
		piiAttested: z.boolean().optional(),
		piiOverrideReason: z.string().trim().min(10).max(500).optional(),
		institutionId: z.string().trim().max(40).nullable().optional(),
		institutionSlug: z.string().trim().max(100).optional(),
	})
	.strict();

const DECISION_TO_STATUS: Record<string, ReportStatus> = {
	publish: 'published',
	request_info: 'needs_info',
	await_redaction: 'awaiting_redaction',
	under_review: 'under_review',
	reject: 'rejected',
	remove: 'removed',
	archive: 'archived',
	resolve: 'resolved',
};

/**
 * Update report status / moderation decision (assigned Moderator or Admin).
 * Verification claims must be backed by evidence: evidence_attached needs
 * at least one evidence file, official_record needs a verified one.
 */
export async function updateReportStatus(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	const parsed = updateStatusSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const {
		status,
		decision,
		verificationLevel,
		publicTitle,
		title,
		publicSummary,
		summary,
		redactionNotes,
		moderatorNote,
		reporterMessage,
		publicNarrative,
		expectedUpdatedAt,
		piiAttested,
		piiOverrideReason,
		institutionId: linkInstitutionId,
		institutionSlug: linkInstitutionSlug,
	} = parsed.data;

	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const report = await Report.findById(id).select('+rawNarrative');
	if (!report) throw notFound();

	const oldStatus = report.status;
	const newStatus: ReportStatus | undefined =
		(decision ? DECISION_TO_STATUS[decision] : undefined) ?? status;
	if (!newStatus) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'সিদ্ধান্ত বেছে নিন।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	if (status && decision && DECISION_TO_STATUS[decision] !== status) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'status ও decision মিলছে না।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}

	assertDecisionAllowed(report, user, newStatus);
	if (
		expectedUpdatedAt &&
		new Date(expectedUpdatedAt).getTime() !== report.updatedAt.getTime()
	) {
		throw new ApiError(
			409,
			'নথিটি ইতিমধ্যে বদলেছে। পৃষ্ঠা রিফ্রেশ করে আবার দেখুন।',
			true,
			true,
			'CONFLICT',
		);
	}

	// Inbox opt-out semantics: `enableAnonymousInbox=false` blocks
	// general staff↔reporter contact (standalone messages, reporter
	// replies, and a reporterMessage attached to a non-decision
	// transition). The one exception is the decision message itself:
	// needs_info/rejected/removed must still record what is needed /
	// why, visible to the token holder on the tracking page, and a
	// needs_info question may still be answered there.
	if (
		reporterMessage &&
		!report.enableAnonymousInbox &&
		!['rejected', 'removed', 'needs_info'].includes(newStatus)
	) {
		throw new ApiError(
			403,
			'অভিযোগকারী গোপন ইনবক্স বন্ধ রেখেছেন, তাই এই সিদ্ধান্তের সঙ্গে সাধারণ বার্তা পাঠানো যাবে না।',
			true,
			true,
			'INBOX_DISABLED',
		);
	}

	if (
		['rejected', 'removed', 'needs_info'].includes(newStatus) &&
		!reporterMessage
	) {
		throw new ApiError(
			400,
			newStatus === 'needs_info'
				? 'অভিযোগকারীর কাছে কোন তথ্য চাইছেন তা reporterMessage-এ লিখুন — এটি তার ট্র্যাকিং পেজে দেখা যাবে।'
				: 'সিদ্ধান্তের কারণ reporterMessage-এ লিখুন — এটি অভিযোগকারীর ট্র্যাকিং পেজে দেখা যাবে।',
			[{ field: 'reporterMessage', message: 'অভিযোগকারীর জন্য বার্তা আবশ্যক' }],
			true,
			'REPORTER_MESSAGE_REQUIRED',
		);
	}

	// Evidence-backed verification levels.
	const effectiveVerification = verificationLevel ?? report.verificationLevel;
	if (
		effectiveVerification === 'evidence_attached' ||
		effectiveVerification === 'official_record'
	) {
		const evidenceFilter: Record<string, unknown> = {
			reportId: report._id,
		};
		if (effectiveVerification === 'official_record') {
			evidenceFilter.verified = true;
		}
		const evidenceCount = await Evidence.countDocuments(evidenceFilter);
		if (evidenceCount === 0) {
			throw new ApiError(
				400,
				effectiveVerification === 'official_record'
					? 'সরকারি নথি (official_record) স্তরের জন্য যাচাইকৃত প্রমাণ প্রয়োজন।'
					: 'প্রমাণ সংযুক্ত স্তরের জন্য অন্তত একটি প্রমাণ ফাইল প্রয়োজন।',
				true,
				true,
				'EVIDENCE_REQUIRED',
			);
		}
	}

	let piiOverride:
		{ reason: string; fields: string[]; labels: string[] } | undefined;
	if (newStatus === 'published') {
		if (piiAttested !== true) {
			throw new ApiError(
				400,
				'প্রকাশের আগে ব্যক্তিগত তথ্য যাচাইয়ের নিশ্চয়তা (piiAttested) দিতে হবে।',
				[{ field: 'piiAttested', message: 'নিশ্চয়তা আবশ্যক' }],
				true,
				'PII_ATTESTATION_REQUIRED',
			);
		}
		if (
			!(publicTitle || title) ||
			!(publicSummary || summary) ||
			!publicNarrative ||
			!verificationLevel ||
			!redactionNotes
		) {
			throw new ApiError(
				400,
				'প্রকাশের আগে শিরোনাম, সারসংক্ষেপ, নিরাপদ বিবরণ, যাচাইয়ের স্তর ও রিডাকশন নোট দিন।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		const publicFields: Array<[string, string | undefined]> = [
			['title', publicTitle || title],
			['summary', publicSummary || summary],
			['narrative', publicNarrative],
			['institutionName', report.institutionName],
			['officeName', report.officeName],
			['accusedName', report.accusedName],
			['accusedDesignation', report.accusedDesignation],
			['serviceName', report.serviceName],
			['referenceNumber', report.referenceNumber],
		];
		const blockingFindings = publicFields.flatMap(([field, value]) =>
			detectPii(value)
				.filter((finding) => finding.severity === 'high')
				.map((finding) => ({ field, label: finding.label })),
		);
		if (blockingFindings.length > 0) {
			const overrideAllowed =
				user.role === 'Admin' && Boolean(piiOverrideReason);
			if (!overrideAllowed) {
				const details = [
					...new Map(
						blockingFindings.map((finding) => [
							`${finding.field}:${finding.label}`,
							{ field: finding.field, labels: [finding.label] },
						]),
					).values(),
				];
				throw new ApiError(
					400,
					'প্রকাশযোগ্য লেখায় ব্যক্তিগত তথ্য (PII) পাওয়া গেছে। রিডাক্ট করে আবার চেষ্টা করুন।',
					details,
					true,
					'PII_BLOCKED',
				);
			}
			piiOverride = {
				reason: piiOverrideReason as string,
				fields: [...new Set(blockingFindings.map((f) => f.field))],
				labels: [...new Set(blockingFindings.map((f) => f.label))],
			};
		}
		if (!report.rawNarrative) report.rawNarrative = report.narrative;
		report.narrative = publicNarrative;
		report.piiFindings = summarisePii(
			publicFields.flatMap(([, value]) => detectPii(value)),
		);
	}

	const previousInstitutionId = report.institutionId;
	if (linkInstitutionId === null) {
		report.institutionId = undefined;
	} else if (linkInstitutionId || linkInstitutionSlug) {
		const resolved = await resolveInstitutionId({
			institutionId: linkInstitutionId,
			institutionSlug: linkInstitutionSlug,
		});
		if (!resolved) {
			throw new ApiError(
				400,
				'নির্বাচিত প্রতিষ্ঠান পাওয়া যায়নি।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		report.institutionId = resolved;
	} else if (!report.institutionId) {
		report.institutionId = await resolveInstitutionId({
			institutionName: report.institutionName,
			institutionNameUnknown: report.institutionNameUnknown,
		});
	}

	report.status = newStatus;
	if (newStatus !== oldStatus) {
		recordStatusEvent(report, newStatus, {
			source: 'moderation',
			actorId: user.id,
		});
	}
	if (verificationLevel) report.verificationLevel = verificationLevel;
	if (publicTitle || title) report.title = publicTitle || title;
	if (publicSummary || summary) report.summary = publicSummary || summary;
	if (redactionNotes) report.redactionNotes = redactionNotes;
	if (moderatorNote) {
		report.moderatorNote = moderatorNote;
		report.moderatorNotes = report.moderatorNotes || [];
		report.moderatorNotes.push({
			author: new Types.ObjectId(user.id),
			body: moderatorNote,
			at: new Date(),
		});
	}
	if (reporterMessage) {
		report.reporterMessages = report.reporterMessages || [];
		if (report.reporterMessages.length < REPORTER_MESSAGE_MAX) {
			report.reporterMessages.push({
				from: 'moderator',
				body: reporterMessage,
				kind: newStatus === 'needs_info' ? 'needs_info' : 'status_decision',
				author: new Types.ObjectId(user.id),
				at: new Date(),
			});
		}
	}
	if (newStatus === 'published') {
		report.publishedAt = new Date();
		report.reviewedBy = new Types.ObjectId(user.id);
	}

	try {
		await report.save();
	} catch (error) {
		if (error instanceof MongooseError.VersionError) {
			throw new ApiError(
				409,
				'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				true,
				true,
				'CONFLICT',
			);
		}
		throw error;
	}

	await writeAuditLog({
		userId: user.id,
		action: decision
			? `report:moderate:${decision}`
			: 'report:status_change',
		targetType: 'report',
		targetId: report._id.toString(),
		details: {
			from: oldStatus,
			to: newStatus,
			decision,
			verificationLevel,
			reporterMessageSent: Boolean(reporterMessage),
			...(newStatus === 'published'
				? {
						piiAttestation: {
							attested: true,
							attestedBy: user.id,
							attestedAt: new Date().toISOString(),
						},
					}
				: {}),
			...(piiOverride ? { piiOverride } : {}),
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	await recomputeInstitutionCounts(previousInstitutionId);
	await recomputeInstitutionCounts(report.institutionId);
	await recomputePersonCountsForAccusedName(report.accusedName);
	const notification =
		newStatus !== oldStatus
			? await notifyReportStatusChange({
					caseId: report.caseId,
					from: oldStatus,
					to: newStatus,
				})
			: { status: 'skipped_no_recipient' as const };

	return {
		data: {
			...transformReport(report.toObject() as ReportLike, {
				internal: true,
			}),
			notification: notification.status,
		},
	};
}

const assignSchema = z
	.object({
		moderatorId: z.union([z.string().trim().max(40), z.null()]).optional(),
		autoAssign: z.boolean().optional(),
	})
	.strict()
	.refine(
		(value) => value.moderatorId !== undefined || value.autoAssign === true,
		{ message: 'একজন মডারেটর নির্বাচন করুন' },
	);

/** Assign a report to a moderator (Admin only; published reports included). */
export async function assignReport(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const parsed = assignSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);

	const report = await Report.findById(id);
	if (!report) throw notFound();
	if (user.role !== 'Admin') {
		throw new ApiError(
			403,
			'শুধু অ্যাডমিন মডারেটর নির্বাচন করতে পারবেন।',
			true,
			true,
			'FORBIDDEN',
		);
	}
	if (TERMINAL_REPORT_STATUSES.includes(report.status)) {
		throw new ApiError(
			409,
			'শেষ হয়ে যাওয়া নথিতে মডারেটর দেওয়া যাবে না।',
			true,
			true,
			'REPORT_NOT_ACTIVE',
		);
	}

	const { moderatorId } = parsed.data;
	let moderator: { _id: Types.ObjectId | string; name: string } | null = null;
	let assignmentMethod = 'manual';

	if (moderatorId === 'auto' || parsed.data.autoAssign === true) {
		const nextMod = await getNextRoundRobinModerator();
		if (!nextMod) {
			throw new ApiError(
				400,
				'কোনো সক্রিয় Moderator পাওয়া যায়নি।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		moderator = { _id: nextMod.id, name: nextMod.name };
		assignmentMethod = 'round_robin';
	} else if (moderatorId === null || moderatorId === '') {
		moderator = null;
		assignmentMethod = 'unassign';
	} else {
		if (!moderatorId || !Types.ObjectId.isValid(moderatorId)) {
			throw new ApiError(
				400,
				'একজন মডারেটর নির্বাচন করুন।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		const found = await User.findOne({
			_id: moderatorId,
			role: 'Moderator',
			isActive: { $ne: false },
		}).select('name');
		if (!found) {
			throw new ApiError(
				400,
				'নির্বাচিত সক্রিয় মডারেটর পাওয়া যায়নি।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}
		moderator = { _id: found._id, name: found.name };
	}

	const previousAssignee = report.assignedTo?.toString();
	report.assignedTo = moderator
		? new Types.ObjectId(String(moderator._id))
		: undefined;
	try {
		await report.save();
	} catch (error) {
		if (error instanceof MongooseError.VersionError) {
			throw new ApiError(
				409,
				'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				true,
				true,
				'CONFLICT',
			);
		}
		throw error;
	}

	await writeAuditLog({
		userId: user.id,
		action: 'report:assign',
		targetType: 'report',
		targetId: report._id.toString(),
		details: {
			assignedTo: moderator ? moderator._id.toString() : null,
			previousAssignee,
			method: assignmentMethod,
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: {
			id: report._id.toString(),
			assignedTo: moderator
				? { id: moderator._id.toString(), name: moderator.name }
				: null,
		},
	};
}

const redactSchema = z
	.object({
		narrative: z.string().trim().min(10).max(20000),
		redactionNotes: z.string().trim().max(2000).optional(),
		expectedUpdatedAt: z.string().datetime().optional(),
	})
	.strict();

/**
 * Redact PII from the narrative (assigned Moderator or Admin).
 * Active reports and already-published reports (privacy leak found
 * after publication) can be redacted; a published report stays
 * published only if the redacted text carries no high-severity PII.
 * The response never contains rawNarrative or other internal fields.
 */
export async function redactReport(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const parsed = redactSchema.safeParse(body);
	if (!parsed.success) throw validationError(parsed.error);
	const { narrative, redactionNotes, expectedUpdatedAt } = parsed.data;

	const report = await Report.findById(id).select('+rawNarrative');
	if (!report) throw notFound();
	assertReviewAccess(report, user);
	if (
		!ACTIVE_REPORT_STATUSES.includes(report.status) &&
		report.status !== 'published'
	) {
		throw new ApiError(
			409,
			'এই নথির পর্যালোচনা শেষ হয়েছে। রিডাক্ট করা যাবে না।',
			true,
			true,
			'REPORT_NOT_ACTIVE',
		);
	}
	if (
		expectedUpdatedAt &&
		new Date(expectedUpdatedAt).getTime() !== report.updatedAt.getTime()
	) {
		throw new ApiError(
			409,
			'নথিটি ইতিমধ্যে বদলেছে। পৃষ্ঠা রিফ্রেশ করে আবার দেখুন।',
			true,
			true,
			'CONFLICT',
		);
	}

	const otherPublicFields = [
		report.title,
		report.summary,
		report.institutionName,
		report.officeName,
		report.accusedName,
		report.accusedDesignation,
		report.serviceName,
		report.referenceNumber,
	];
	const findingsAfter = [
		...detectPii(narrative),
		...otherPublicFields.flatMap((field) => detectPii(field)),
	];
	if (
		report.status === 'published' &&
		findingsAfter.some((finding) => finding.severity === 'high')
	) {
		throw new ApiError(
			400,
			'প্রকাশিত লেখায় এখনো ব্যক্তিগত তথ্য (PII) আছে। সম্পূর্ণ রিডাক্ট করুন অথবা নথিটি সরান।',
			[
				{
					field: 'narrative',
					labels: [
						...new Set(
							findingsAfter
								.filter(
									(finding) => finding.severity === 'high',
								)
								.map((finding) => finding.label),
						),
					],
				},
			],
			true,
			'PII_BLOCKED',
		);
	}

	const oldNarrative = report.narrative;
	const piiFoundBefore = detectPii(oldNarrative).length;
	if (!report.rawNarrative) report.rawNarrative = oldNarrative;
	report.narrative = narrative;
	if (redactionNotes) report.redactionNotes = redactionNotes;
	report.piiFindings = summarisePii(findingsAfter);

	try {
		await report.save();
	} catch (error) {
		if (error instanceof MongooseError.VersionError) {
			throw new ApiError(
				409,
				'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				true,
				true,
				'CONFLICT',
			);
		}
		throw error;
	}

	await writeAuditLog({
		userId: user.id,
		action: 'report:redact',
		targetType: 'report',
		targetId: report._id.toString(),
		details: {
			oldNarrativeLength: oldNarrative.length,
			newNarrativeLength: narrative.length,
			piiFoundBefore,
			piiFoundAfter: findingsAfter.length,
			redactionNotesRecorded: Boolean(redactionNotes),
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: {
			id: report._id.toString(),
			caseId: report.caseId,
			status: report.status,
			narrative: report.narrative,
			piiFindings: report.piiFindings,
			updatedAt: report.updatedAt.toISOString(),
		},
	};
}

const moderatorMessageSchema = z
	.object({
		body: z.string().trim().min(1).max(REPORTER_MESSAGE_BODY_MAX).optional(),
		message: z
			.string()
			.trim()
			.min(1)
			.max(REPORTER_MESSAGE_BODY_MAX)
			.optional(),
		reporterMessage: z
			.string()
			.trim()
			.min(1)
			.max(REPORTER_MESSAGE_BODY_MAX)
			.optional(),
	})
	.strict()
	.refine((v) => Boolean(v.body || v.message || v.reporterMessage), {
		message: 'বার্তা লিখুন',
		path: ['body'],
	});

/**
 * Staff → reporter inbox message without a status change
 * (POST /reports/:id/messages, assigned Moderator or Admin).
 * Delivered to the token holder on the track endpoint; audited as
 * `report:message` (body itself is not copied into the audit log).
 */
export async function sendModeratorMessage(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const user = actor.user!;
	if (!Types.ObjectId.isValid(String(id))) throw notFound();
	const parsed = moderatorMessageSchema.safeParse(body ?? {});
	if (!parsed.success) throw validationError(parsed.error);
	const text = (parsed.data.body ||
		parsed.data.message ||
		parsed.data.reporterMessage) as string;

	const report = await Report.findById(id);
	if (!report) throw notFound();
	assertReviewAccess(report, user);
	// Opt-out enforcement: no general staff contact when the reporter
	// disabled the anonymous inbox. Decision messages (needs_info /
	// rejected / removed) travel with the status change instead.
	if (!report.enableAnonymousInbox) {
		throw new ApiError(
			403,
			'অভিযোগকারী গোপন ইনবক্স বন্ধ রেখেছেন, তাই সাধারণ বার্তা পাঠানো যাবে না। তথ্য চাওয়া বা সিদ্ধান্তের বার্তা সিদ্ধান্তের সঙ্গে পাঠান।',
			true,
			true,
			'INBOX_DISABLED',
		);
	}
	report.reporterMessages = report.reporterMessages || [];
	if (report.reporterMessages.length >= REPORTER_MESSAGE_MAX) {
		throw new ApiError(
			409,
			'এই কেসে বার্তার সীমা পূর্ণ হয়ে গেছে।',
			true,
			true,
			'MESSAGE_LIMIT_REACHED',
		);
	}
	report.reporterMessages.push({
		from: 'moderator',
		body: text,
		kind: 'moderator_message',
		author: new Types.ObjectId(user.id),
		at: new Date(),
	});
	await report.save();

	await writeAuditLog({
		userId: user.id,
		action: 'report:message',
		targetType: 'report',
		targetId: report._id.toString(),
		details: { status: report.status, messageLength: text.length },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			id: report._id.toString(),
			caseId: report.caseId,
			status: report.status,
			reporterMessages: transformReporterMessages(
				report.reporterMessages,
			),
			messages: transformReporterMessages(report.reporterMessages),
		},
	};
}

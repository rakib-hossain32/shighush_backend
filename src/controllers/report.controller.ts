import { Request, Response, NextFunction } from 'express';
import { Types, Error as MongooseError } from 'mongoose';
import { z } from 'zod';
import User from '@/models/user.model';
import Evidence from '@/models/evidence.model';
import {
	ACTIVE_REPORT_STATUSES,
	assertActiveReport,
	assertDecisionAllowed,
	assertReviewAccess,
} from '@/utils/moderationPolicy';
import { randomBytes } from 'crypto';
import Report from '@/models/report.model';
import AuditLog from '@/models/auditLog.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { detectPii, summarisePii } from '@/utils/piiDetection';
import { generateCaseId } from '@/utils/caseId';
import { type CreateReportInput } from '@/validation/report.validation';
import { officeNameBn } from '@/utils/officeNameBn';
import { getNextRoundRobinModerator } from '@/utils/moderatorAssignment';

/** Extended request type carrying data pre-validated by the validate() middleware. */
type ValidatedRequest<T> = Request & { validated: T };

/**
 * Create new report (PUBLIC endpoint)
 */
export const createReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		// Data is pre-validated and typed by the validate(createReportSchema) middleware.
		const data = (req as ValidatedRequest<CreateReportInput>).validated;

		// Detect PII in narrative
		const piiFindings = detectPii(data.narrative);
		const piiSummary = summarisePii(piiFindings);

		// Generate case ID and one-time secret token
		const reportCount = await Report.countDocuments();
		const caseId = generateCaseId(reportCount + 1);
		const secretToken = randomBytes(32).toString('hex');

		// Auto-assign to next moderator via Round-Robin
		const autoAssignedModerator = await getNextRoundRobinModerator();

		// Create report
		const report = await Report.create({
			caseId,
			secretToken,
			...data,
			officeName: officeNameBn(data.officeName),
			incidentDate: new Date(data.incidentDate),
			piiFindings: piiSummary,
			status: 'received',
			verificationLevel: 'unverified',
			assignedTo: autoAssignedModerator?.id || undefined,
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: {
				caseId: report.caseId,
				id: report._id,
				/**
				 * secretToken is returned exactly once at submission time.
				 * It is NEVER stored in plain text after this response.
				 * The reporter must save it immediately.
				 */
				secretToken,
				message:
					'রিপোর্ট সফলভাবে জমা হয়েছে। রিভিউ করার পর প্রকাশ করা হবে।',
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * List reports (PUBLIC for published, ADMIN for all)
 */
export const listReports = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const isStaff = !!authReq.user;

		const page = Math.max(1, parseInt(req.query.page as string) || 1);
		const limit = Math.min(
			100,
			Math.max(1, parseInt(req.query.limit as string) || 20),
		);
		const skip = (page - 1) * limit;

		type ReportFilter = Record<string, unknown>;
		const filters: ReportFilter = {};

		if (!isStaff) {
			// Public only sees published reports
			filters.status = 'published';
		} else {
			// Staff (Admin/Moderator) can filter by status or view all
			if (req.query.status) {
				const rawStatus = req.query.status;
				let statusList: string[] = [];
				if (Array.isArray(rawStatus)) {
					statusList = rawStatus.map(String);
				} else if (typeof rawStatus === 'string') {
					statusList = rawStatus.split(',').map((s) => s.trim());
				}

				if (statusList.includes('under_review'))
					statusList.push('awaiting_redaction');
				if (statusList.length > 0) {
					// Map 'submitted' and 'received' synonymously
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
					filters.status = { $in: statusList };
				}
			}
		}

		if (
			isStaff &&
			req.query.view !== undefined &&
			req.query.view !== 'all'
		) {
			const statuses =
				req.query.view === 'completed'
					? [
							'published',
							'resolved',
							'rejected',
							'removed',
							'archived',
						]
					: ACTIVE_REPORT_STATUSES;
			filters.$and = [{ status: { $in: statuses } }];
			if (req.query.view !== 'completed') filters.publishedAt = null;
		}
		if (isStaff && req.query.assignment === 'mine')
			filters.assignedTo = authReq.user!.id;
		if (isStaff && req.query.assignment === 'unassigned')
			filters.assignedTo = null;

		if (req.query.category) {
			const rawCat = req.query.category;
			if (Array.isArray(rawCat)) {
				filters.category = { $in: rawCat };
			} else if (typeof rawCat === 'string' && rawCat.includes(',')) {
				filters.category = { $in: rawCat.split(',') };
			} else {
				filters.category = rawCat;
			}
		}

		if (req.query.area) {
			const rawArea = req.query.area;
			if (Array.isArray(rawArea)) {
				filters.area = { $in: rawArea };
			} else if (typeof rawArea === 'string' && rawArea.includes(',')) {
				filters.area = { $in: rawArea.split(',') };
			} else {
				filters.area = rawArea;
			}
		}

		if (req.query.verificationLevel) {
			const rawVl = req.query.verificationLevel;
			if (Array.isArray(rawVl)) {
				filters.verificationLevel = { $in: rawVl };
			} else if (typeof rawVl === 'string' && rawVl.includes(',')) {
				filters.verificationLevel = { $in: rawVl.split(',') };
			} else {
				filters.verificationLevel = rawVl;
			}
		}

		if (req.query.flaggedOnly === '1' || req.query.flaggedOnly === 'true') {
			filters['piiFindings.0'] = { $exists: true };
		}

		if (req.query.search && typeof req.query.search === 'string') {
			const term = req.query.search
				.trim()
				.slice(0, 120)
				.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			if (term) {
				filters.$or = [
					{ caseId: { $regex: term, $options: 'i' } },
					{ title: { $regex: term, $options: 'i' } },
					{ narrative: { $regex: term, $options: 'i' } },
					{ institutionName: { $regex: term, $options: 'i' } },
					{ officeName: { $regex: term, $options: 'i' } },
				];
			}
		}

		const [reports, total] = await Promise.all([
			Report.find(filters)
				.populate('institutionId', 'slug nameBn category')
				.populate('assignedTo', 'name')
				.sort({
					createdAt: req.query.sort === 'oldest' ? 1 : -1,
					_id: req.query.sort === 'oldest' ? 1 : -1,
				})
				.skip(skip)
				.limit(limit)
				.select(
					isStaff
						? ''
						: '-piiFindings -reviewedBy -rawNarrative -moderatorNote -moderatorNotes -redactionNotes -assignedTo',
				)
				.lean(),
			Report.countDocuments(filters),
		]);

		// Transform reports to ensure consistent structure
		const transformedReports = reports.map((report) => {
			const r = report as typeof report & {
				institutionId?: {
					_id?: unknown;
					nameBn?: string;
					slug?: string;
				};
			};
			const institutionData =
				r.institutionId && typeof r.institutionId === 'object'
					? {
							id: String(r.institutionId._id ?? ''),
							nameBn:
								r.institutionId.nameBn ||
								r.institutionName ||
								'অজানা প্রতিষ্ঠান',
							slug: r.institutionId.slug || '',
						}
					: {
							id: '',
							nameBn: r.institutionName || 'অজানা প্রতিষ্ঠান',
							slug: '',
						};

			const fallbackTitle =
				report.title?.trim() ||
				(report.narrative
					? report.narrative.slice(0, 75).trim()
					: '') ||
				`${institutionData.nameBn}-এ অনিয়মের অভিযোগ`;

			const fallbackSummary =
				report.summary?.trim() ||
				(report.narrative
					? report.narrative.length > 140
						? `${report.narrative.slice(0, 140).trim()}...`
						: report.narrative
					: '');

			return {
				...report,
				id: report._id.toString(),
				assignedTo: report.assignedTo
					? {
							id: String(report.assignedTo._id),
							name:
								(
									report.assignedTo as unknown as {
										name?: string;
									}
								).name || 'মডারেটর',
						}
					: undefined,
				money:
					report.moneyAmount != null
						? {
								amount: report.moneyAmount,
								type: report.moneyType,
								officialFee: report.officialFee,
							}
						: undefined,
				publicId: report.caseId || '',
				title: fallbackTitle,
				summary: fallbackSummary,
				slug: report.caseId || report._id.toString(),
				institution: institutionData,
				location: {
					area: report.area || '',
					officeName: officeNameBn(report.officeName),
				},
				institutionNameUnknown: Boolean(report.institutionNameUnknown),
				submittedAt:
					(report.createdAt as Date | undefined)?.toISOString() ??
					new Date().toISOString(),
				publishedAt:
					(report.publishedAt as Date | undefined)?.toISOString() ??
					'',
				updatedAt:
					(report.updatedAt as Date | undefined)?.toISOString() ??
					new Date().toISOString(),
			};
		});

		// Return in ApiListResponse format
		res.json({
			data: transformedReports,
			meta: {
				page,
				limit,
				total,
				totalPages: Math.ceil(total / limit),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Helper to transform a raw/lean Report document into consistent PublicReport shape
 */
function transformReportToPublic(report: any) {
	type PopulatedInstitution = {
		_id?: unknown;
		nameBn?: string;
		slug?: string;
		category?: string;
	};
	const rd = report as typeof report & {
		institutionId?: PopulatedInstitution;
	};
	const institutionData =
		rd.institutionId && typeof rd.institutionId === 'object'
			? {
					id: String(rd.institutionId._id ?? ''),
					nameBn:
						rd.institutionId.nameBn ||
						rd.institutionName ||
						'অজানা প্রতিষ্ঠান',
					slug: rd.institutionId.slug || 'unknown',
				}
			: {
					id: '',
					nameBn: rd.institutionName || 'অজানা প্রতিষ্ঠান',
					slug: 'unknown',
				};

	const fallbackTitle =
		report.title?.trim() ||
		(report.narrative ? report.narrative.slice(0, 75).trim() : '') ||
		`${institutionData.nameBn}-এ অনিয়মের অভিযোগ`;

	const fallbackSummary =
		report.summary?.trim() ||
		(report.narrative
			? report.narrative.length > 140
				? `${report.narrative.slice(0, 140).trim()}...`
				: report.narrative
			: '');

	const timeline = [
		{
			id: 't-1',
			status: 'submitted',
			note: 'অভিযোগ নথিভুক্ত হয়েছে',
			at:
				(report.createdAt as Date | undefined)?.toISOString() ??
				new Date().toISOString(),
		},
		...(report.status === 'published' && report.publishedAt
			? [
					{
						id: 't-2',
						status: 'published',
						note: 'নাগরিক স্বার্থে যাচাই করে প্রকাশ করা হয়েছে',
						at:
							(
								report.publishedAt as Date | undefined
							)?.toISOString() ?? new Date().toISOString(),
					},
				]
			: []),
	];

	return {
		...report,
		id: report._id.toString(),
		publicId: report.caseId || '',
		slug: report.caseId || report._id.toString(),
		title: fallbackTitle,
		summary: fallbackSummary,
		narrative: report.narrative || '',
		category: report.category || 'other',
		status: report.status || 'submitted',
		verificationLevel: report.verificationLevel || 'unverified',
		institution: institutionData,
		institutionNameUnknown: Boolean(report.institutionNameUnknown),
		location: {
			area: report.area || '',
			officeName: officeNameBn(report.officeName),
		},
		incidentDate: {
			from:
				(report.incidentDate as Date | undefined)?.toISOString() ?? '',
			precision: report.incidentDatePrecision || 'exact',
		},
		money:
			report.moneyAmount !== undefined
				? {
						amount: report.moneyAmount,
						currency: 'BDT',
						type: report.moneyType || 'unknown',
						officialFee: report.officialFee,
					}
				: undefined,
		evidence: [],
		timeline,
		submittedAt:
			(report.createdAt as Date | undefined)?.toISOString() ??
			new Date().toISOString(),
		publishedAt:
			(report.publishedAt as Date | undefined)?.toISOString() ?? '',
		updatedAt:
			(report.updatedAt as Date | undefined)?.toISOString() ??
			new Date().toISOString(),
	};
}

/**
 * Get report by caseId (PUBLIC for published, ADMIN for all)
 */
export const getReportByCaseId = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const rawCaseId = req.params.caseId;
		const caseId = Array.isArray(rawCaseId)
			? rawCaseId[0]
			: String(rawCaseId ?? '');
		const authReq = req as AuthRequest;
		const isStaff = !!authReq.user;

		const decodedId = decodeURIComponent(caseId);
		const filters: Record<string, any> = {
			$or: [
				{ caseId: caseId },
				{ caseId: decodedId },
				{
					caseId: {
						$regex: new RegExp(
							`^${caseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
							'i',
						),
					},
				},
			],
		};
		if (!isStaff) {
			filters.status = 'published';
		}

		const report = await Report.findOne(filters)
			.populate('institutionId', 'slug nameBn category')
			.populate(
				isStaff
					? [
							{ path: 'assignedTo', select: 'name' },
							{ path: 'moderatorNotes.author', select: 'name' },
						]
					: [],
			)
			.select(
				isStaff
					? '+rawNarrative'
					: '-piiFindings -reviewedBy -secretToken -rawNarrative -moderatorNote -moderatorNotes -redactionNotes -assignedTo',
			)
			.lean();

		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'Report not found',
			);
		}

		const transformedReport = transformReportToPublic(report);

		res.json({
			data: transformedReport,
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Update report status / moderation decision (ADMIN/MODERATOR)
 */
export const updateReportStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;
		const payload = z
			.object({
				status: z
					.enum(['under_review', 'published', 'rejected', 'removed'])
					.optional(),
				decision: z
					.enum(['publish', 'request_info', 'reject', 'remove'])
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
				expectedUpdatedAt: z.string().datetime().optional(),
			})
			.safeParse(req.body);
		if (!payload.success)
			throw new ApiError(400, 'সিদ্ধান্তের তথ্য সঠিক নয়।');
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
			publicNarrative,
			expectedUpdatedAt,
		} = payload.data;

		if (!Types.ObjectId.isValid(String(id)))
			throw new ApiError(404, 'নথি পাওয়া যায়নি।');
		const report = await Report.findById(id).select('+rawNarrative');
		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'Report not found',
			);
		}

		const oldStatus = report.status;
		let newStatus = status;

		if (decision) {
			switch (decision) {
				case 'publish':
					newStatus = 'published';
					break;
				case 'request_info':
					newStatus = 'under_review';
					break;
				case 'reject':
					newStatus = 'rejected';
					break;
				case 'remove':
					newStatus = 'removed';
					break;
				default:
					throw new ApiError(
						Constants.HTTP_STATUS.BAD_REQUEST,
						'Invalid decision',
					);
			}
		}

		if (
			!newStatus ||
			![
				'received',
				'under_review',
				'awaiting_redaction',
				'published',
				'rejected',
				'archived',
				'removed',
			].includes(newStatus)
		) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'Invalid status or decision',
			);
		}

		assertDecisionAllowed(report, authReq.user!, newStatus);
		if (
			expectedUpdatedAt &&
			new Date(expectedUpdatedAt).getTime() !== report.updatedAt.getTime()
		)
			throw new ApiError(
				409,
				'নথিটি ইতিমধ্যে বদলেছে। পৃষ্ঠা রিফ্রেশ করে আবার দেখুন।',
			);
		if (['rejected', 'removed'].includes(newStatus) && !moderatorNote)
			throw new ApiError(400, 'সিদ্ধান্তের কারণ লিখুন।');
		if (newStatus === 'published') {
			if (
				!(publicTitle || title) ||
				!publicSummary ||
				!publicNarrative ||
				!verificationLevel ||
				!redactionNotes
			)
				throw new ApiError(
					400,
					'প্রকাশের আগে শিরোনাম, সারসংক্ষেপ, নিরাপদ বিবরণ, যাচাইয়ের স্তর ও রিডাকশন নোট দিন।',
				);
			if (!report.rawNarrative) report.rawNarrative = report.narrative;
			report.narrative = publicNarrative;
			report.piiFindings = summarisePii(detectPii(publicNarrative));
		}
		report.status = newStatus;

		if (verificationLevel) {
			report.verificationLevel = verificationLevel;
		}

		if (publicTitle || title) {
			report.title = publicTitle || title;
		}

		if (publicSummary || summary) {
			report.summary = publicSummary || summary;
		}

		if (redactionNotes) {
			report.redactionNotes = redactionNotes;
		}

		if (moderatorNote) {
			report.moderatorNote = moderatorNote;
			if (!report.moderatorNotes) {
				report.moderatorNotes = [];
			}
			report.moderatorNotes.push({
				author: authReq.user!.id as any,
				body: moderatorNote,
				at: new Date(),
			});
		}

		if (newStatus === 'published' && !report.publishedAt) {
			report.publishedAt = new Date();
			report.reviewedBy = authReq.user!.id as any;
		}

		try {
			await report.save();
		} catch (error) {
			if (error instanceof MongooseError.VersionError)
				throw new ApiError(
					409,
					'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				);
			throw error;
		}

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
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
				publicTitle: publicTitle || title,
				moderatorNote,
				redactionNotes,
			},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		// Transform response
		const reportData = report.toObject();
		res.json({
			success: true,
			data: {
				...reportData,
				id: reportData._id.toString(),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Assign a report to an admin-selected moderator
 */
export const assignReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;

		const report = await Report.findById(id);
		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'Report not found',
			);
		}

		if (authReq.user?.role !== 'Admin')
			throw new ApiError(
				403,
				'শুধু অ্যাডমিন মডারেটর নির্বাচন করতে পারবেন।',
			);
		assertActiveReport(report);
		const moderatorId = req.body.moderatorId;
		let moderator: { _id: Types.ObjectId | string; name: string } | null =
			null;
		let assignmentMethod = 'manual';

		if (moderatorId === 'auto' || req.body.autoAssign === true) {
			const nextMod = await getNextRoundRobinModerator();
			if (!nextMod)
				throw new ApiError(400, 'কোনো Moderator পাওয়া যায়নি।');
			moderator = { _id: nextMod.id, name: nextMod.name };
			assignmentMethod = 'round_robin';
		} else if (moderatorId === null || moderatorId === '') {
			moderator = null;
		} else {
			if (
				typeof moderatorId !== 'string' ||
				!Types.ObjectId.isValid(moderatorId)
			) {
				throw new ApiError(400, 'একজন মডারেটর নির্বাচন করুন।');
			}
			const found = await User.findOne({
				_id: moderatorId,
				role: 'Moderator',
			}).select('name');
			if (!found)
				throw new ApiError(400, 'নির্বাচিত মডারেটর পাওয়া যায়নি।');
			moderator = { _id: found._id, name: found.name };
		}

		const previousAssignee = report.assignedTo?.toString();
		report.assignedTo = moderator
			? new Types.ObjectId(String(moderator._id))
			: undefined;
		try {
			await report.save();
		} catch (error) {
			if (error instanceof MongooseError.VersionError)
				throw new ApiError(
					409,
					'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				);
			throw error;
		}

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: 'report:assign',
			targetType: 'report',
			targetId: report._id.toString(),
			details: {
				assignedTo: moderator ? moderator._id.toString() : null,
				previousAssignee,
				method: assignmentMethod,
			},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: {
				id: report._id.toString(),
				assignedTo: moderator
					? { id: moderator._id.toString(), name: moderator.name }
					: null,
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Redact PII from narrative (ADMIN only)
 */
export const redactReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;
		const { narrative } = req.body;

		if (!narrative || typeof narrative !== 'string') {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'Narrative required',
			);
		}

		const report = await Report.findById(id);
		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'Report not found',
			);
		}

		assertReviewAccess(report, authReq.user!);
		assertActiveReport(report);
		const oldNarrative = report.narrative;
		if (!report.rawNarrative) report.rawNarrative = oldNarrative;
		report.narrative = narrative;

		// Re-detect PII after redaction
		const piiFindings = detectPii(narrative);
		report.piiFindings = summarisePii(piiFindings);

		try {
			await report.save();
		} catch (error) {
			if (error instanceof MongooseError.VersionError)
				throw new ApiError(
					409,
					'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
				);
			throw error;
		}

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: 'report:redact',
			targetType: 'report',
			targetId: report._id.toString(),
			details: {
				oldNarrativeLength: oldNarrative.length,
				newNarrativeLength: narrative.length,
				piiFoundBefore: report.piiFindings.length,
				piiFoundAfter: piiFindings.length,
			},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		// Transform response
		const reportData = report.toObject();
		res.json({
			data: {
				...reportData,
				id: reportData._id.toString(),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Get report by ID (ADMIN/MODERATOR for moderation)
 */
export const getReportById = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const rawId = req.params.id;
		const id = Array.isArray(rawId) ? rawId[0] : String(rawId ?? '');
		const authReq = req as AuthRequest;
		const isStaff = !!authReq.user;

		let query: Record<string, any>;
		if (Types.ObjectId.isValid(id)) {
			query = { $or: [{ _id: id }, { caseId: id }] };
		} else {
			const decodedId = decodeURIComponent(id);
			query = {
				$or: [
					{ caseId: id },
					{ caseId: decodedId },
					{
						caseId: {
							$regex: new RegExp(
								`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
								'i',
							),
						},
					},
				],
			};
		}

		if (!isStaff) {
			query.status = 'published';
		}

		const report = await Report.findOne(query)
			.populate('institutionId', 'slug nameBn category')
			.populate(
				isStaff
					? [
							{ path: 'assignedTo', select: 'name' },
							{ path: 'moderatorNotes.author', select: 'name' },
						]
					: [],
			)
			.select(
				isStaff
					? '+rawNarrative'
					: '-piiFindings -reviewedBy -secretToken -rawNarrative -moderatorNote -moderatorNotes -redactionNotes -assignedTo',
			)
			.lean();

		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'Report not found',
			);
		}

		const transformedReport = transformReportToPublic(report);
		if (isStaff) {
			const staff = report as unknown as {
				assignedTo?: { _id: unknown; name?: string };
				moderatorNotes?: Array<{
					_id?: unknown;
					author?: { name?: string };
					body: string;
					at: Date;
				}>;
			};
			transformedReport.rawNarrative =
				report.rawNarrative || report.narrative || '';
			transformedReport.assignedTo = staff.assignedTo
				? {
						id: String(staff.assignedTo._id),
						name: staff.assignedTo.name || 'মডারেটর',
					}
				: undefined;
			transformedReport.moderatorNotes = (staff.moderatorNotes || []).map(
				(note, index) => ({
					id: String(note._id || index),
					author: note.author?.name || 'মডারেটর',
					body: note.body,
					at: note.at,
				}),
			);
			transformedReport.accused =
				report.accusedName || report.accusedDesignation
					? [
							{
								nameSubmitted: report.accusedName,
								designationSubmitted: report.accusedDesignation,
							},
						]
					: [];
			const evidence = await Evidence.find({ reportId: report._id })
				.sort({ createdAt: -1 })
				.lean();
			transformedReport.evidence = evidence.map((item) => ({
				id: String(item._id),
				title: item.originalFilename || 'সংযুক্ত প্রমাণ',
				type: item.type,
				visibility: 'private',
				reviewPath: item.url,
				detail: Math.ceil(item.fileSize / 1024) + ' KB',
			}));
		}

		res.json({
			data: transformedReport,
		});
	} catch (err) {
		next(err);
	}
};

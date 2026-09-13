import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { randomBytes } from 'crypto';
import Report from '@/models/report.model';
import AuditLog from '@/models/auditLog.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { detectPii, summarisePii } from '@/utils/piiDetection';
import { generateCaseId } from '@/utils/caseId';
import { type CreateReportInput } from '@/validation/report.validation';

/** Extended request type carrying data pre-validated by the validate() middleware. */
type ValidatedRequest<T> = Request & { validated: T };

/**
 * Create new report (PUBLIC endpoint)
 */
export const createReport = async (
	req: Request,
	res: Response,
	next: NextFunction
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

		// Create report
		const report = await Report.create({
			caseId,
			secretToken,
			...data,
			incidentDate: new Date(data.incidentDate),
			piiFindings: piiSummary,
			status: 'received',
			verificationLevel: 'unverified',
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
				message: 'রিপোর্ট সফলভাবে জমা হয়েছে। রিভিউ করার পর প্রকাশ করা হবে।',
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
	next: NextFunction
) => {
	try {
		const authReq = req as AuthRequest;
		const isStaff = !!authReq.user;

		const page = parseInt(req.query.page as string) || 1;
		const limit = parseInt(req.query.limit as string) || 20;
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

				if (statusList.length > 0) {
					// Map 'submitted' and 'received' synonymously
					if (statusList.includes('submitted') && !statusList.includes('received')) {
						statusList.push('received');
					}
					if (statusList.includes('received') && !statusList.includes('submitted')) {
						statusList.push('submitted');
					}
					filters.status = { $in: statusList };
				}
			}
		}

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
			const term = req.query.search.trim();
			if (term) {
				filters.$or = [
					{ caseId: { $regex: term, $options: 'i' } },
					{ title: { $regex: term, $options: 'i' } },
					{ narrative: { $regex: term, $options: 'i' } },
					{ institutionName: { $regex: term, $options: 'i' } },
				];
			}
		}

		const [reports, total] = await Promise.all([
			Report.find(filters)
				.populate('institutionId', 'slug nameBn category')
				.sort({ createdAt: -1 })
				.skip(skip)
				.limit(limit)
				.select(isStaff ? '' : '-piiFindings -reviewedBy')
				.lean(),
			Report.countDocuments(filters),
		]);

		// Transform reports to ensure consistent structure
		const transformedReports = reports.map((report) => {
			const r = report as typeof report & { institutionId?: { _id?: unknown; nameBn?: string; slug?: string } };
			const institutionData = r.institutionId && typeof r.institutionId === 'object'
				? {
						id: String(r.institutionId._id ?? ''),
						nameBn: r.institutionId.nameBn || r.institutionName || 'অজানা প্রতিষ্ঠান',
						slug: r.institutionId.slug || '',
					}
				: {
						id: '',
						nameBn: r.institutionName || 'অজানা প্রতিষ্ঠান',
						slug: '',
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

			return {
				...report,
				id: report._id.toString(),
				publicId: report.caseId || '',
				title: fallbackTitle,
				summary: fallbackSummary,
				slug: report.caseId || report._id.toString(),
				institution: institutionData,
				location: {
					area: report.area || '',
				},
				submittedAt: (report.createdAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
				publishedAt: (report.publishedAt as Date | undefined)?.toISOString() ?? '',
				updatedAt: (report.updatedAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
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
	type PopulatedInstitution = { _id?: unknown; nameBn?: string; slug?: string; category?: string };
	const rd = report as typeof report & { institutionId?: PopulatedInstitution };
	const institutionData = rd.institutionId && typeof rd.institutionId === 'object'
		? {
				id: String(rd.institutionId._id ?? ''),
				nameBn: rd.institutionId.nameBn || rd.institutionName || 'অজানা প্রতিষ্ঠান',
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
			at: (report.createdAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
		},
		...(report.status === 'published' && report.publishedAt
			? [
					{
						id: 't-2',
						status: 'published',
						note: 'নাগরিক স্বার্থে যাচাই করে প্রকাশ করা হয়েছে',
						at: (report.publishedAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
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
		location: {
			area: report.area || '',
			officeName: report.officeName || '',
		},
		incidentDate: {
			from: (report.incidentDate as Date | undefined)?.toISOString() ?? '',
			precision: report.incidentDatePrecision || 'exact',
		},
		money: report.moneyAmount !== undefined
			? {
					amount: report.moneyAmount,
					currency: 'BDT',
					type: report.moneyType || 'unknown',
					officialFee: report.officialFee,
			  }
			: undefined,
		evidence: [],
		timeline,
		submittedAt: (report.createdAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
		publishedAt: (report.publishedAt as Date | undefined)?.toISOString() ?? '',
		updatedAt: (report.updatedAt as Date | undefined)?.toISOString() ?? new Date().toISOString(),
	};
}

/**
 * Get report by caseId (PUBLIC for published, ADMIN for all)
 */
export const getReportByCaseId = async (
	req: Request,
	res: Response,
	next: NextFunction
) => {
	try {
		const rawCaseId = req.params.caseId;
		const caseId = Array.isArray(rawCaseId) ? rawCaseId[0] : String(rawCaseId ?? '');
		const authReq = req as AuthRequest;
		const isStaff = !!authReq.user;

		const decodedId = decodeURIComponent(caseId);
		const filters: Record<string, any> = {
			$or: [
				{ caseId: caseId },
				{ caseId: decodedId },
				{ caseId: { $regex: new RegExp(`^${caseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
			],
		};
		if (!isStaff) {
			filters.status = 'published';
		}

		const report = await Report.findOne(filters)
			.populate('institutionId', 'slug nameBn category')
			.select(isStaff ? '' : '-piiFindings -reviewedBy -secretToken')
			.lean();

		if (!report) {
			throw new ApiError(Constants.HTTP_STATUS.NOT_FOUND, 'Report not found');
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
	next: NextFunction
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;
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
		} = req.body;

		const report = await Report.findById(id);
		if (!report) {
			throw new ApiError(Constants.HTTP_STATUS.NOT_FOUND, 'Report not found');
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
					throw new ApiError(Constants.HTTP_STATUS.BAD_REQUEST, 'Invalid decision');
			}
		}

		if (!newStatus || !['received', 'under_review', 'awaiting_redaction', 'published', 'rejected', 'archived', 'removed'].includes(newStatus)) {
			throw new ApiError(Constants.HTTP_STATUS.BAD_REQUEST, 'Invalid status or decision');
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

		await report.save();

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: decision ? `report:moderate:${decision}` : 'report:status_change',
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
 * Assign report to current moderator (ADMIN/MODERATOR)
 */
export const assignReport = async (
	req: Request,
	res: Response,
	next: NextFunction
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;

		const report = await Report.findById(id);
		if (!report) {
			throw new ApiError(Constants.HTTP_STATUS.NOT_FOUND, 'Report not found');
		}

		report.assignedTo = authReq.user!.id as any;
		await report.save();

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: 'report:assign',
			targetType: 'report',
			targetId: report._id.toString(),
			details: { assignedTo: authReq.user!.id },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.json({
			success: true,
			data: {
				id: report._id.toString(),
				assignedTo: { id: authReq.user!.id, name: (authReq.user as any).name || 'মডারেটর' },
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
	next: NextFunction
) => {
	try {
		const { id } = req.params;
		const authReq = req as AuthRequest;
		const { narrative } = req.body;

		if (!narrative || typeof narrative !== 'string') {
			throw new ApiError(Constants.HTTP_STATUS.BAD_REQUEST, 'Narrative required');
		}

		const report = await Report.findById(id);
		if (!report) {
			throw new ApiError(Constants.HTTP_STATUS.NOT_FOUND, 'Report not found');
		}

		const oldNarrative = report.narrative;
		report.narrative = narrative;

		// Re-detect PII after redaction
		const piiFindings = detectPii(narrative);
		report.piiFindings = summarisePii(piiFindings);

		await report.save();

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
	next: NextFunction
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
					{ caseId: { $regex: new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
				],
			};
		}

		if (!isStaff) {
			query.status = 'published';
		}

		const report = await Report.findOne(query)
			.populate('institutionId', 'slug nameBn category')
			.select(isStaff ? '' : '-piiFindings -reviewedBy -secretToken')
			.lean();

		if (!report) {
			throw new ApiError(Constants.HTTP_STATUS.NOT_FOUND, 'Report not found');
		}

		const transformedReport = transformReportToPublic(report);

		res.json({
			data: transformedReport,
		});
	} catch (err) {
		next(err);
	}
};

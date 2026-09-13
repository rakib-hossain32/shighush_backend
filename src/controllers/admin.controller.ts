import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import User from '@/models/user.model';
import AuditLog from '@/models/auditLog.model';
import Report from '@/models/report.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { AuthRequest } from '@/middlewares/auth.middleware';

/**
 * Get dashboard overview stats (ADMIN/MODERATOR)
 */
export const getDashboardStats = async (
	_req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const [
			totalReports,
			awaitingReview,
			published,
			piiAlertsReports,
			todayReports,
		] = await Promise.all([
			Report.countDocuments(),
			Report.countDocuments({ status: { $in: ['received', 'submitted', 'needs_info', 'under_review'] } }),
			Report.countDocuments({ status: { $in: ['published', 'resolved'] } }),
			// Get actual reports with PII findings, not just count
			Report.find({
				piiFindings: { $exists: true, $ne: [] },
				status: { $in: ['received', 'submitted', 'needs_info', 'under_review'] },
			})
				.populate('institutionId', 'nameBn slug')
				.sort({ createdAt: -1 })
				.limit(10)
				.lean(),
			Report.countDocuments({
				createdAt: {
					$gte: new Date(new Date().setHours(0, 0, 0, 0)),
				},
			}),
		]);

		res.json({
			data: {
				metrics: [
					{ key: 'total', label: 'মোট রিপোর্ট', value: totalReports },
					{
						key: 'queue',
						label: 'রিভিউ প্রয়োজন',
						value: awaitingReview,
					},
					{ key: 'published', label: 'প্রকাশিত', value: published },
					{ key: 'today', label: 'আজকের', value: todayReports },
				],
				piiAlerts: piiAlertsReports.map((report: any) => {
					// Safely extract institution data
					const institutionData =
						report.institutionId &&
						typeof report.institutionId === 'object'
							? {
									id:
										report.institutionId._id?.toString() ||
										'',
									nameBn:
										report.institutionId.nameBn ||
										report.institutionName ||
										'অজানা প্রতিষ্ঠান',
									slug: report.institutionId.slug || '',
								}
							: {
									id: '',
									nameBn:
										report.institutionName ||
										'অজানা প্রতিষ্ঠান',
									slug: '',
								};

					return {
						id: report._id.toString(),
						publicId: report.caseId || '',
						title:
							report.narrative?.substring(0, 100) ||
							'শিরোনাম নেই',
						summary: report.narrative?.substring(0, 200) || '',
						category: report.category || 'other',
						status: report.status || 'received',
						institution: institutionData,
						location: {
							area: report.area || '',
						},
						piiFindings: report.piiFindings || [],
						submittedAt:
							report.createdAt?.toISOString() ||
							new Date().toISOString(),
						verificationLevel:
							report.verificationLevel || 'unverified',
						rawNarrative: report.narrative || '',
						moderatorNotes: [],
						evidence: [],
						slug: '',
						narrative: report.narrative || '',
						publishedAt: report.publishedAt?.toISOString() || '',
						updatedAt:
							report.updatedAt?.toISOString() ||
							new Date().toISOString(),
					};
				}),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * List users (ADMIN only)
 */
export const listUsers = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const page = parseInt(req.query.page as string) || 1;
		const limit = parseInt(req.query.limit as string) || 20;
		const skip = (page - 1) * limit;

		const filters: any = {};

		if (req.query.role) {
			filters.role = req.query.role;
		}

		const [users, total] = await Promise.all([
			User.find(filters)
				.select('-password')
				.sort({ createdAt: -1 })
				.skip(skip)
				.limit(limit)
				.lean(),
			User.countDocuments(filters),
		]);

		// Transform users to ensure id field exists
		const transformedUsers = users.map((user: any) => ({
			...user,
			id: user._id.toString(),
			createdAt: user.createdAt.toISOString(),
			lastLoginAt: user.lastLoginAt?.toISOString(),
		}));

		// Return in ApiListResponse format
		res.json({
			data: transformedUsers,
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
 * Create user (ADMIN only)
 */
const createUserSchema = z.object({
	name: z.string().min(2).max(100),
	email: z.string().email(),
	password: z.string().min(6),
	role: z.enum(['Admin', 'Moderator']),
});

export const createUser = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const result = createUserSchema.safeParse(req.body);

		if (!result.success) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'Invalid input',
				result.error.errors,
			);
		}

		// Check if email already exists
		const existing = await User.findOne({ email: result.data.email });
		if (existing) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'User with this email already exists',
			);
		}

		const user = await User.create(result.data);

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: 'user:create',
			targetType: 'user',
			targetId: user._id.toString(),
			details: { email: user.email, role: user.role },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		// Remove password from response
		const userObj = user.toObject();
		delete userObj.password;

		res.status(Constants.HTTP_STATUS.CREATED).json({
			data: {
				...userObj,
				id: userObj._id.toString(),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * Update user role (ADMIN only)
 */
export const updateUserRole = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const authReq = req as AuthRequest;
		const { id } = req.params;
		const { role } = req.body;

		if (!['Admin', 'Moderator'].includes(role)) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'Invalid role',
			);
		}

		const user = await User.findByIdAndUpdate(
			id,
			{ role },
			{ new: true },
		).select('-password');

		if (!user) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'User not found',
			);
		}

		// Audit log
		await AuditLog.create({
			userId: authReq.user!.id,
			action: 'user:role_change',
			targetType: 'user',
			targetId: user._id.toString(),
			details: { role },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		const userObj = user.toObject();
		res.json({
			data: {
				...userObj,
				id: userObj._id.toString(),
			},
		});
	} catch (err) {
		next(err);
	}
};

/**
 * List audit logs (ADMIN only)
 */
export const listAuditLogs = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const page = parseInt(req.query.page as string) || 1;
		const limit = parseInt(req.query.limit as string) || 50;
		const skip = (page - 1) * limit;

		const filters: any = {};

		if (req.query.userId) {
			filters.userId = req.query.userId;
		}

		if (req.query.action) {
			filters.action = req.query.action;
		}

		if (req.query.targetType) {
			filters.targetType = req.query.targetType;
		}

		const [logs, total] = await Promise.all([
			AuditLog.find(filters)
				.populate('userId', 'name email role')
				.sort({ createdAt: -1 })
				.skip(skip)
				.limit(limit)
				.lean(),
			AuditLog.countDocuments(filters),
		]);

		function getAuditSummary(action: string, details: any): string {
			if (!details) return action;
			if (action.includes('publish') || (action.includes('status') && details.to === 'published')) {
				return `নথি প্রকাশ করা হয়েছে ${details.verificationLevel ? `(যাচাই স্তর: ${details.verificationLevel})` : ''}`;
			}
			if (action.includes('reject') || (action.includes('status') && details.to === 'rejected')) {
				return `নথি প্রত্যাখ্যান করা হয়েছে${details.moderatorNote ? ` (কারণ: ${details.moderatorNote})` : ''}`;
			}
			if (action.includes('remove') || (action.includes('status') && details.to === 'removed')) {
				return `নথি অপসারণ করা হয়েছে${details.moderatorNote ? ` (কারণ: ${details.moderatorNote})` : ''}`;
			}
			if (action.includes('request_info') || (action.includes('status') && details.to === 'under_review')) {
				return 'অতিরিক্ত তথ্যের জন্য অপেক্ষমাণ রাখা হয়েছে';
			}
			if (action.includes('redact')) {
				return `ব্যক্তিগত তথ্য রিডাকশন সম্পন্ন (${details.piiFoundAfter ?? 0}টি চিহ্নিত)`;
			}
			if (action.includes('assign')) {
				return 'মডারেটর নথির রিভিউ দায়িত্ব গ্রহণ করেছেন';
			}
			if (action.includes('user:create') || action.includes('user.create')) {
				return `নতুন স্টাফ একাউন্ট তৈরি: ${details.email || ''} (${details.role === 'Admin' ? 'অ্যাডমিন' : 'মডারেটর'})`;
			}
			if (action.includes('role')) {
				return `স্টাফের ভূমিকা পরিবর্তন: ${details.role === 'Admin' ? 'অ্যাডমিন' : 'মডারেটর'}`;
			}
			return typeof details === 'string' ? details : JSON.stringify(details);
		}

		// Transform logs to ensure proper structure
		const transformedLogs = logs.map((log: any) => {
			const normalizedAction = log.action ? log.action.replace(':', '.') : 'unknown';
			return {
				id: log._id.toString(),
				actor: {
					id: log.userId?._id?.toString() || '',
					name: log.userId?.name || 'অ্যাডমিন',
					role: log.userId?.role || 'Moderator',
				},
				action: normalizedAction,
				target: {
					type: log.targetType,
					id: log.targetId,
				},
				summary: getAuditSummary(log.action, log.details),
				at: log.createdAt.toISOString(),
			};
		});

		// Return in ApiListResponse format
		res.json({
			data: transformedLogs,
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

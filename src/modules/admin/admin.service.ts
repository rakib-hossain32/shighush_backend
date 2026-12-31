import User from '@/modules/users/user.model';
import AuditLog from '@/modules/admin/auditLog.model';
import { writeAuditLog } from '@/modules/admin/audit.service';
import { moderatorReadScope } from '@/modules/reports/moderationPolicy';
import { z } from 'zod';
import Report from '@/modules/reports/report.model';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import { Types } from 'mongoose';
import {
	createUserSchema,
	updateUserRoleSchema,
} from '@/modules/users/user.validation';
import { escapeRegExp, paginationMeta } from '@/shared/lib/pagination';

/** List query for GET /admin/users (page/limit/role/isActive/search). */
export interface ListUsersQuery {
	page: number;
	limit: number;
	skip: number;
	role?: string;
	isActive?: string;
	/** Case-insensitive substring match on name or email. */
	search?: string;
}

/** List query for GET /admin/audit-logs. */
export interface ListAuditLogsQuery {
	page: number;
	limit: number;
	skip: number;
	userId?: string;
	action?: string;
	targetType?: string;
	/** Case-insensitive substring match on action, targetType or targetId. */
	search?: string;
	/** Inclusive createdAt lower bound. */
	from?: Date;
	/** Inclusive createdAt upper bound. */
	to?: Date;
}

/**
 * Dashboard overview stats (stats:read).
 * Admin sees platform totals; a Moderator sees only their scope
 * (assigned + unassigned + published). Metrics include `pending`
 * (same queue count as `queue`) for the frontend overview cards.
 */
export async function getDashboardStats(
	actor: ActorContext,
): Promise<ServiceResult> {
	const user = actor.user!;
	const scope: Record<string, unknown> =
		user.role === 'Moderator' ? moderatorReadScope(user) : {};
	const queueStatuses = [
		'received',
		'submitted',
		'needs_info',
		'under_review',
		'awaiting_redaction',
	];
	const startOfToday = new Date();
	startOfToday.setHours(0, 0, 0, 0);

	const [
		totalReports,
		awaitingReview,
		published,
		piiAlertsReports,
		todayReports,
	] = await Promise.all([
		Report.countDocuments(scope),
		Report.countDocuments({ ...scope, status: { $in: queueStatuses } }),
		Report.countDocuments({
			...scope,
			status: { $in: ['published', 'resolved'] },
		}),
		Report.find({
			...scope,
			piiFindings: { $exists: true, $ne: [] },
			status: { $in: queueStatuses },
		})
			.populate('institutionId', 'nameBn slug')
			.sort({ createdAt: -1 })
			.limit(10)
			.lean(),
		Report.countDocuments({
			...scope,
			createdAt: { $gte: startOfToday },
		}),
	]);

	return {
		data: {
			metrics: [
				{ key: 'total', label: 'মোট রিপোর্ট', value: totalReports },
				{
					key: 'queue',
					label: 'রিভিউ প্রয়োজন',
					value: awaitingReview,
				},
				{
					key: 'pending',
					label: 'অপেক্ষমাণ',
					value: awaitingReview,
				},
				{ key: 'published', label: 'প্রকাশিত', value: published },
				{ key: 'today', label: 'আজকের', value: todayReports },
			],
			piiAlerts: piiAlertsReports.map((report) => {
				const institution =
					report.institutionId &&
					typeof report.institutionId === 'object' &&
					'nameBn' in report.institutionId
						? (report.institutionId as unknown as {
								_id?: unknown;
								nameBn?: string;
								slug?: string;
							})
						: undefined;
				return {
					id: report._id.toString(),
					publicId: report.caseId || '',
					title:
						report.title ||
						report.narrative?.substring(0, 100) ||
						'শিরোনাম নেই',
					summary: report.summary || '',
					category: report.category || 'other',
					status: report.status || 'received',
					institution: {
						id: institution?._id ? String(institution._id) : '',
						nameBn:
							institution?.nameBn ||
							report.institutionName ||
							'অজানা প্রতিষ্ঠান',
						slug: institution?.slug || '',
					},
					location: { area: report.area || '' },
					piiFindings: report.piiFindings || [],
					submittedAt:
						report.createdAt?.toISOString() ??
						new Date().toISOString(),
					verificationLevel: report.verificationLevel || 'unverified',
					slug: report.caseId || '',
					publishedAt: report.publishedAt?.toISOString() || '',
					updatedAt:
						report.updatedAt?.toISOString() ??
						new Date().toISOString(),
				};
			}),
		},
	};
}

/**
 * List users (ADMIN only)
 */
export async function listUsers(query: ListUsersQuery): Promise<ServiceResult> {
	const { page, limit, skip } = query;

	const filters: Record<string, unknown> = {};
	const role = query.role;
	if (role === 'Admin' || role === 'Moderator') {
		filters.role = role;
	}
	const isActive = query.isActive;
	if (isActive === 'true') filters.isActive = { $ne: false };
	if (isActive === 'false') filters.isActive = false;
	if (query.search) {
		const term = escapeRegExp(query.search);
		filters.$or = [
			{ name: { $regex: term, $options: 'i' } },
			{ email: { $regex: term, $options: 'i' } },
		];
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

	const transformedUsers = users.map((user) => ({
		id: user._id.toString(),
		name: user.name,
		email: user.email,
		role: user.role,
		isActive: user.isActive !== false,
		createdAt: user.createdAt.toISOString(),
		updatedAt: user.updatedAt?.toISOString(),
		lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
	}));

	return {
		data: transformedUsers,
		meta: paginationMeta(page, limit, total),
	};
}

/**
 * Create user (ADMIN only)
 */
export async function createUser(
	actor: ActorContext,
	body: unknown,
): Promise<ServiceResult> {
	const result = createUserSchema.safeParse(body);

	if (!result.success) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'দেওয়া তথ্য সঠিক নয়।',
			result.error.errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			})),
			true,
			'VALIDATION_ERROR',
		);
	}

	// Email is normalised by the schema (trim + lowercase); check for a
	// duplicate before creating.
	const existing = await User.findOne({ email: result.data.email })
		.select('_id')
		.lean();
	if (existing) {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			'এই ইমেইল দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট আছে।',
			true,
			true,
			'DUPLICATE_EMAIL',
		);
	}

	const user = await User.create(result.data);

	await writeAuditLog({
		userId: actor.user!.id,
		action: 'user:create',
		targetType: 'user',
		targetId: user._id.toString(),
		details: { email: user.email, role: user.role },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			id: user._id.toString(),
			name: user.name,
			email: user.email,
			role: user.role,
			isActive: user.isActive !== false,
			createdAt: user.createdAt.toISOString(),
			lastLoginAt: null,
		},
	};
}

/**
 * Update user role (ADMIN only)
 */
export async function updateUserRole(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	if (!Types.ObjectId.isValid(String(id))) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const parsed = updateUserRoleSchema.safeParse(body);
	if (!parsed.success) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'ভূমিকা Admin অথবা Moderator হতে হবে।',
			parsed.error.errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			})),
			true,
			'VALIDATION_ERROR',
		);
	}
	const { role } = parsed.data;

	// Lockout guards: an Admin cannot demote themselves, and the last
	// remaining Admin cannot be demoted.
	if (role !== 'Admin' && String(id) === actor.user!.id) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'নিজের ভূমিকা নিজে পরিবর্তন করা যাবে না।',
			true,
			true,
			'SELF_ROLE_CHANGE',
		);
	}
	const target = await User.findById(id).select('role');
	if (!target) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	if (target.role === 'Admin' && role !== 'Admin') {
		const adminCount = await User.countDocuments({ role: 'Admin' });
		if (adminCount <= 1) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'শেষ অ্যাডমিনের ভূমিকা পরিবর্তন করা যাবে না।',
				true,
				true,
				'LAST_ADMIN',
			);
		}
	}

	// Bump tokenVersion so tokens issued under the old role die now.
	const user = await User.findByIdAndUpdate(
		id,
		{ role, $inc: { tokenVersion: 1 } },
		{ new: true, runValidators: true },
	).select('-password');

	if (!user) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}

	await writeAuditLog({
		userId: actor.user!.id,
		action: 'user:role_change',
		targetType: 'user',
		targetId: user._id.toString(),
		details: { role },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: {
			id: user._id.toString(),
			name: user.name,
			email: user.email,
			role: user.role,
			isActive: user.isActive !== false,
			createdAt: user.createdAt.toISOString(),
			lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
		},
	};
}

const updateUserActiveSchema = z.object({ isActive: z.boolean() }).strict();

/**
 * Activate/deactivate a staff account (Admin only). Deactivation bumps
 * tokenVersion so live tokens die immediately. Guards: cannot deactivate
 * yourself or the last active Admin.
 */
export async function updateUserActive(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	if (!Types.ObjectId.isValid(String(id))) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const parsed = updateUserActiveSchema.safeParse(body);
	if (!parsed.success) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'isActive মানটি true অথবা false হতে হবে।',
			parsed.error.errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			})),
			true,
			'VALIDATION_ERROR',
		);
	}
	const { isActive } = parsed.data;

	if (!isActive && String(id) === actor.user!.id) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'নিজের অ্যাকাউন্ট নিজে নিষ্ক্রিয় করা যাবে না।',
			true,
			true,
			'SELF_DEACTIVATE',
		);
	}
	const target = await User.findById(id).select('role isActive');
	if (!target) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	if (!isActive && target.role === 'Admin' && target.isActive !== false) {
		const activeAdmins = await User.countDocuments({
			role: 'Admin',
			isActive: { $ne: false },
		});
		if (activeAdmins <= 1) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'শেষ সক্রিয় অ্যাডমিনকে নিষ্ক্রিয় করা যাবে না।',
				true,
				true,
				'LAST_ADMIN',
			);
		}
	}

	const user = await User.findByIdAndUpdate(
		id,
		isActive ? { isActive } : { isActive, $inc: { tokenVersion: 1 } },
		{ new: true, runValidators: true },
	).select('-password');
	if (!user) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'ব্যবহারকারী পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}

	await writeAuditLog({
		userId: actor.user!.id,
		action: isActive ? 'user:activate' : 'user:deactivate',
		targetType: 'user',
		targetId: user._id.toString(),
		details: { isActive },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: {
			id: user._id.toString(),
			name: user.name,
			email: user.email,
			role: user.role,
			isActive: user.isActive !== false,
			createdAt: user.createdAt.toISOString(),
			lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
		},
	};
}

/**
 * List audit logs (ADMIN only)
 */
export async function listAuditLogs(
	query: ListAuditLogsQuery,
): Promise<ServiceResult> {
	const { page, limit, skip } = query;

	const filters: Record<string, unknown> = {};
	const userId = query.userId;
	if (userId && Types.ObjectId.isValid(userId)) {
		filters.userId = userId;
	}
	const action = query.action;
	if (action) filters.action = action;
	const targetType = query.targetType;
	if (
		targetType &&
		[
			'report',
			'user',
			'institution',
			'appeal',
			'flag',
			'person',
			'evidence',
		].includes(targetType)
	) {
		filters.targetType = targetType;
	}
	if (query.search) {
		const term = escapeRegExp(query.search);
		filters.$or = [
			{ action: { $regex: term, $options: 'i' } },
			{ targetType: { $regex: term, $options: 'i' } },
			{ targetId: { $regex: term, $options: 'i' } },
		];
	}
	const createdAt: Record<string, Date> = {};
	if (query.from) createdAt.$gte = query.from;
	if (query.to) createdAt.$lte = query.to;
	if (Object.keys(createdAt).length > 0) filters.createdAt = createdAt;

	const [logs, total] = await Promise.all([
		AuditLog.find(filters)
			.populate('userId', 'name email role')
			.sort({ createdAt: -1 })
			.skip(skip)
			.limit(limit)
			.lean(),
		AuditLog.countDocuments(filters),
	]);

	function getAuditSummary(action: string, rawDetails: unknown): string {
		const details = (rawDetails ?? {}) as Record<string, unknown>;
		if (!rawDetails) return action;
		if (
			action.includes('publish') ||
			(action.includes('status') && details.to === 'published')
		) {
			return `নথি প্রকাশ করা হয়েছে ${details.verificationLevel ? `(যাচাই স্তর: ${details.verificationLevel})` : ''}`;
		}
		if (
			action.includes('reject') ||
			(action.includes('status') && details.to === 'rejected')
		) {
			return `নথি প্রত্যাখ্যান করা হয়েছে${details.moderatorNote ? ` (কারণ: ${details.moderatorNote})` : ''}`;
		}
		if (
			action.includes('remove') ||
			(action.includes('status') && details.to === 'removed')
		) {
			return `নথি অপসারণ করা হয়েছে${details.moderatorNote ? ` (কারণ: ${details.moderatorNote})` : ''}`;
		}
		if (
			action.includes('request_info') ||
			(action.includes('status') && details.to === 'under_review')
		) {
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
		return typeof rawDetails === 'string' ? rawDetails : action;
	}

	// Transform logs to ensure proper structure
	const transformedLogs = logs.map((log) => {
		const normalizedAction = log.action
			? log.action.replace(':', '.')
			: 'unknown';
		return {
			id: log._id.toString(),
			actor: {
				id:
					log.userId && typeof log.userId === 'object'
						? String(
								(log.userId as unknown as { _id?: unknown })
									._id ?? '',
							)
						: '',
				name:
					log.userId && typeof log.userId === 'object'
						? ((log.userId as unknown as { name?: string }).name ??
							'অ্যাডমিন')
						: 'অ্যাডমিন',
				role:
					log.userId && typeof log.userId === 'object'
						? ((log.userId as unknown as { role?: string }).role ??
							'Moderator')
						: 'Moderator',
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

	return {
		data: transformedLogs,
		meta: paginationMeta(page, limit, total),
	};
}

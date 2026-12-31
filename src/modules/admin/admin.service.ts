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
import Appeal from '@/modules/appeals/appeal.model';
import Flag from '@/modules/flags/flag.model';
import {
	displayAction,
	storedActionsForFilter,
} from '@/modules/admin/auditAction';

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
	const isModerator = user.role === 'Moderator';
	const scope: Record<string, unknown> = isModerator
		? moderatorReadScope(user)
		: {};
	const queueStatuses = [
		'received',
		'submitted',
		'needs_info',
		'under_review',
		'awaiting_redaction',
	];
	// "Today" in Bangladesh time (UTC+6, no DST), not server-local —
	// on Vercel the server clock is UTC and the card silently meant
	// a different day for the first six hours.
	const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
	const dhakaNow = new Date(Date.now() + DHAKA_OFFSET_MS);
	const startOfToday = new Date(
		Date.UTC(
			dhakaNow.getUTCFullYear(),
			dhakaNow.getUTCMonth(),
			dhakaNow.getUTCDate(),
		) - DHAKA_OFFSET_MS,
	);
	const piiFilter = {
		...scope,
		piiFindings: { $exists: true, $ne: [] },
		status: { $in: queueStatuses },
	};

	// Appeal/flag queues are scoped the same way their list endpoints
	// scope them: Admin sees all; a Moderator only signals on reports
	// assigned to them or unassigned. Counts are real countDocuments /
	// aggregates — never the length of a capped sample list.
	async function signalCounts(
		model: typeof Appeal | typeof Flag,
		match: Record<string, unknown>,
	): Promise<number> {
		if (!isModerator) return model.countDocuments(match);
		const [row] = await model.aggregate([
			{ $match: match },
			{
				$lookup: {
					from: 'reports',
					localField: 'reportId',
					foreignField: '_id',
					as: 'reportDoc',
					pipeline: [{ $project: { assignedTo: 1 } }],
				},
			},
			{ $unwind: { path: '$reportDoc', preserveNullAndEmptyArrays: true } },
			{
				$match: {
					$or: [
						{ 'reportDoc.assignedTo': new Types.ObjectId(user.id) },
						{ 'reportDoc.assignedTo': null },
						{ 'reportDoc.assignedTo': { $exists: false } },
						{ reportDoc: { $exists: false } },
					],
				},
			},
			{ $count: 'count' },
		]);
		return (row?.count as number | undefined) ?? 0;
	}

	const [
		totalReports,
		awaitingReview,
		publishedOnly,
		resolvedOnly,
		needsInfo,
		piiCount,
		piiAlertsReports,
		todayReports,
		oldestQueue,
		queueByStatusRows,
		appealsPending,
		appealsUrgent,
		flagsOpen,
	] = await Promise.all([
		Report.countDocuments(scope),
		Report.countDocuments({ ...scope, status: { $in: queueStatuses } }),
		Report.countDocuments({ ...scope, status: 'published' }),
		Report.countDocuments({ ...scope, status: 'resolved' }),
		Report.countDocuments({ ...scope, status: 'needs_info' }),
		Report.countDocuments(piiFilter),
		Report.find(piiFilter)
			.populate('institutionId', 'nameBn slug')
			.sort({ createdAt: -1 })
			.limit(10)
			.lean(),
		Report.countDocuments({
			...scope,
			createdAt: { $gte: startOfToday },
		}),
		Report.findOne({ ...scope, status: { $in: queueStatuses } })
			.sort({ createdAt: 1 })
			.select('createdAt')
			.lean(),
		Report.aggregate([
			{
				// Aggregates do not cast string ids; rebuild the moderator
				// scope with a real ObjectId so counts cannot read as zero.
				$match: {
					...(isModerator
						? {
								$or: [
									{ assignedTo: new Types.ObjectId(user.id) },
									{ assignedTo: null },
									{ assignedTo: { $exists: false } },
									{ status: 'published' },
								],
							}
						: {}),
					status: { $in: queueStatuses },
				},
			},
			{ $group: { _id: '$status', count: { $sum: 1 } } },
		]),
		signalCounts(Appeal, {
			status: { $in: ['received', 'in_review'] },
		}),
		signalCounts(Appeal, {
			status: { $in: ['received', 'in_review'] },
			reason: { $in: ['privacy_risk', 'privacy_violation'] },
		}),
		signalCounts(Flag, { status: 'open' }),
	]);

	const queueByStatus: Record<string, number> = Object.fromEntries(
		queueStatuses.map((status) => [status, 0]),
	);
	for (const row of queueByStatusRows as Array<{
		_id: string;
		count: number;
	}>) {
		queueByStatus[row._id] = row.count;
	}

	return {
		data: {
			/** Whose numbers these are — label panels with it, never mix. */
			scope: isModerator ? 'moderator' : 'all',
			scopeLabel: isModerator
				? 'আপনার দায়িত্বের মধ্যে (নিজের + দায়িত্বহীন + প্রকাশিত)'
				: 'সারা প্ল্যাটফর্ম',
			generatedAt: new Date().toISOString(),
			/** True counts (not page/sample lengths). */
			counts: {
				total: totalReports,
				queue: awaitingReview,
				pending: awaitingReview,
				published: publishedOnly,
				resolved: resolvedOnly,
				publishedOrResolved: publishedOnly + resolvedOnly,
				needsInfo,
				piiCount,
				today: todayReports,
				todayTimezone: 'Asia/Dhaka',
				appealsPending,
				appealsUrgent,
				flagsOpen,
				queueByStatus,
				oldestQueueAt: oldestQueue?.createdAt?.toISOString() ?? null,
			},
			piiCount,
			/** piiAlerts list is capped at 10; piiCount is the real total. */
			piiAlertsTruncated: piiCount > piiAlertsReports.length,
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
				{ key: 'published', label: 'প্রকাশিত', value: publishedOnly },
				{ key: 'resolved', label: 'নিষ্পত্তি', value: resolvedOnly },
				{ key: 'needs_info', label: 'তথ্য অপেক্ষমাণ', value: needsInfo },
				{ key: 'pii', label: 'PII সতর্কতা', value: piiCount },
				{ key: 'today', label: 'আজকের', value: todayReports },
				{
					key: 'appeals_pending',
					label: 'অমীমাংসিত আপিল',
					value: appealsPending,
				},
				{
					key: 'appeals_urgent',
					label: 'জরুরি (গোপনীয়তা) আপিল',
					value: appealsUrgent,
				},
				{ key: 'flags_open', label: 'খোলা ফ্ল্যাগ', value: flagsOpen },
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
	// Accept stored colon slugs, dotted display slugs and legacy UI
	// aliases alike (report.publish / appeal.decision / …). Filtering
	// by exact stored slug only was the slug-mismatch bug.
	const storedActions = storedActionsForFilter(query.action);
	if (storedActions) {
		filters.action =
			storedActions.length === 1
				? storedActions[0]
				: { $in: storedActions };
	}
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
			'institution_response',
		].includes(targetType)
	) {
		filters.targetType = targetType;
	}
	if (query.search) {
		const term = escapeRegExp(query.search);
		const regex = { $regex: term, $options: 'i' };
		// Actor name/email search (the placeholder always promised it):
		// resolve matching staff first, then match their entries.
		const matchingActors = await User.find({
			$or: [{ name: regex }, { email: regex }],
		})
			.select('_id')
			.limit(100)
			.lean();
		const searchActions = storedActionsForFilter(query.search.trim());
		filters.$or = [
			{ action: regex },
			...(searchActions ? [{ action: { $in: searchActions } }] : []),
			{ targetType: regex },
			{ targetId: regex },
			{ 'details.caseId': regex },
			{ 'details.email': regex },
			{ 'details.decision': regex },
			{ 'details.resolution': regex },
			...(matchingActors.length > 0
				? [{ userId: { $in: matchingActors.map((u) => u._id) } }]
				: []),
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
		const display = displayAction(action);
		switch (display) {
			case 'report.publish':
				return `নথি প্রকাশ করা হয়েছে${details.verificationLevel ? ` (যাচাই স্তর: ${details.verificationLevel})` : ''}`;
			case 'report.reject':
				return 'নথি প্রত্যাখ্যান করা হয়েছে';
			case 'report.remove':
				return 'নথি অপসারণ করা হয়েছে';
			case 'report.request_info':
				return 'অভিযোগকারীর কাছে অতিরিক্ত তথ্য চাওয়া হয়েছে';
			case 'report.await_redaction':
				return 'রিডাকশনের জন্য অপেক্ষমাণ রাখা হয়েছে';
			case 'report.under_review':
				return 'নথি পর্যালোচনায় নেওয়া হয়েছে';
			case 'report.archive':
				return 'নথি আর্কাইভ করা হয়েছে';
			case 'report.resolve':
				return 'নথি নিষ্পত্তি হিসেবে চিহ্নিত হয়েছে';
			case 'report.status_change':
				return `নথির অবস্থা বদলেছে: ${details.from ?? ''} → ${details.to ?? ''}`;
			case 'report.redact':
				return `ব্যক্তিগত তথ্য রিডাকশন সম্পন্ন (${details.piiFoundAfter ?? 0}টি চিহ্নিত)`;
			case 'report.assign':
				return details.assignedTo
					? 'মডারেটরকে নথির দায়িত্ব দেওয়া হয়েছে'
					: 'নথির দায়িত্ব সরানো হয়েছে';
			case 'report.message':
				return 'অভিযোগকারীর ইনবক্সে বার্তা পাঠানো হয়েছে';
			case 'user.create':
				return `নতুন স্টাফ একাউন্ট তৈরি: ${details.email || ''} (${details.role === 'Admin' ? 'অ্যাডমিন' : 'মডারেটর'})`;
			case 'user.role_change':
				return `স্টাফের ভূমিকা পরিবর্তন: ${details.role === 'Admin' ? 'অ্যাডমিন' : 'মডারেটর'}`;
			case 'user.activate':
				return 'স্টাফ একাউন্ট সক্রিয় করা হয়েছে';
			case 'user.deactivate':
				return 'স্টাফ একাউন্ট নিষ্ক্রিয় করা হয়েছে';
			case 'user.password_change':
				return 'স্টাফ পাসওয়ার্ড পরিবর্তন করেছেন';
			case 'appeal.decision': {
				const effect = details.reportEffect as
					{ from?: string; to?: string; applied?: boolean } | undefined;
				const effectText =
					details.status === 'upheld'
						? ` — নথির উপর প্রভাব: ${details.reportAction ?? 'none'}${effect ? ` (${effect.from} → ${effect.to})` : ''}`
						: '';
				return `আপিলের সিদ্ধান্ত: ${details.status ?? ''}${effectText}`;
			}
			case 'flag.decision':
				return `ফ্ল্যাগের সিদ্ধান্ত: ${details.status ?? ''}`;
			case 'institution.create':
				return 'প্রতিষ্ঠান যোগ করা হয়েছে';
			case 'institution.update':
				return 'প্রতিষ্ঠান হালনাগাদ করা হয়েছে';
			case 'institution.delete':
				return 'প্রতিষ্ঠান মোছা হয়েছে';
			case 'institution_response.create':
				return 'প্রতিষ্ঠানের জবাব যোগ করা হয়েছে';
			case 'institution_response.update':
				return 'প্রতিষ্ঠানের জবাব হালনাগাদ করা হয়েছে';
			case 'person.create':
				return 'ব্যক্তির রেকর্ড তৈরি করা হয়েছে';
			case 'person.visibility_change':
				return `ব্যক্তির নামের দৃশ্যমানতা বদলেছে: ${details.to ?? details.nameVisibility ?? ''}`;
			case 'evidence.upload':
				return 'প্রমাণ আপলোড হয়েছে';
			case 'evidence.verify':
				return 'প্রমাণ যাচাই/দৃশ্যমানতা বদলেছে';
			case 'evidence.delete':
				return 'প্রমাণ মোছা হয়েছে';
			default:
				return display;
		}
	}

	const transformedLogs = logs.map((log) => {
		const actor =
			log.userId && typeof log.userId === 'object'
				? (log.userId as unknown as {
						_id?: unknown;
						name?: string;
						email?: string;
						role?: string;
					})
				: undefined;
		return {
			id: log._id.toString(),
			actor: {
				id: actor?._id ? String(actor._id) : '',
				name: actor?.name ?? 'অ্যাডমিন',
				email: actor?.email,
				role: actor?.role ?? 'Moderator',
			},
			/** Dotted display slug the UI labels (report.publish, …). */
			action: displayAction(log.action),
			/** Stored colon slug, for exact filtering/debugging. */
			rawAction: log.action,
			target: {
				type: log.targetType,
				id: log.targetId,
			},
			summary: getAuditSummary(log.action, log.details),
			/** Structured details (Admin-only endpoint) for dispute review. */
			details: log.details ?? null,
			ipAddress: log.ipAddress ?? null,
			at: log.createdAt.toISOString(),
		};
	});

	return {
		data: transformedLogs,
		meta: paginationMeta(page, limit, total),
	};
}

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
import Institution from '@/modules/institutions/institution.model';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import Person from '@/modules/people/person.model';
import Evidence from '@/modules/evidence/evidence.model';
import {
	displayAction,
	storedActionsForFilter,
} from '@/modules/admin/auditAction';
import AdminGuard from '@/modules/admin/adminGuard.model';
import { randomUUID } from 'crypto';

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
			.sort({ createdAt: -1, _id: -1 })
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

const ADMIN_GUARD_KEY = 'last-active-admin';
const ADMIN_GUARD_TTL_MS = 10_000;
const ADMIN_GUARD_WAIT_MS = 5_000;

function userNotFound(): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.NOT_FOUND,
		'ব্যবহারকারী পাওয়া যায়নি।',
		true,
		true,
		'NOT_FOUND',
	);
}

function lastAdminError(): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.CONFLICT,
		'শেষ সক্রিয় অ্যাডমিনকে সরানো যাবে না — অন্তত একজন সক্রিয় অ্যাডমিন থাকতে হবে।',
		true,
		true,
		'LAST_ADMIN',
	);
}

/**
 * Run `fn` holding the singleton last-active-Admin mutex. Demoting or
 * deactivating an active Admin is only safe as a serialised
 * re-read + count + update: two Admins acting on each other
 * concurrently must not both pass the count check and leave zero
 * active Admins (lockout recoverable only by direct DB edit).
 */
async function withAdminGuard<T>(fn: () => Promise<T>): Promise<T> {
	const owner = randomUUID();
	const deadline = Date.now() + ADMIN_GUARD_WAIT_MS;
	for (;;) {
		const now = new Date();
		const lockedUntil = new Date(now.getTime() + ADMIN_GUARD_TTL_MS);
		let acquired = await AdminGuard.findOneAndUpdate(
			{
				key: ADMIN_GUARD_KEY,
				$or: [
					{ lockedUntil: { $lte: now } },
					{ lockedUntil: { $exists: false } },
					{ lockedUntil: null },
				],
			},
			{ $set: { lockOwner: owner, lockedUntil } },
			{ new: true },
		);
		if (!acquired) {
			// First ever use: create the singleton. A duplicate-key race
			// just means another request created it first — retry.
			try {
				acquired = await AdminGuard.create({
					key: ADMIN_GUARD_KEY,
					lockOwner: owner,
					lockedUntil,
				});
			} catch (err) {
				if ((err as { code?: number }).code !== 11000) throw err;
			}
		}
		if (acquired && acquired.lockOwner === owner) break;
		if (Date.now() >= deadline) {
			throw new ApiError(
				Constants.HTTP_STATUS.CONFLICT,
				'অন্য একজন অ্যাডমিনের স্টাফ পরিবর্তন চলছে। একটু পরে আবার চেষ্টা করুন।',
				true,
				true,
				'ADMIN_GUARD_BUSY',
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	try {
		return await fn();
	} finally {
		await AdminGuard.updateOne(
			{ key: ADMIN_GUARD_KEY, lockOwner: owner },
			{ $set: { lockedUntil: new Date(0) }, $unset: { lockOwner: 1 } },
		).catch(() => undefined);
	}
}

/**
 * Inside the guard: the actor must STILL be an active Admin (their
 * token/role was checked at request start, but a concurrent demotion
 * may have landed since), and at least one OTHER active Admin must
 * remain after the target leaves the active-Admin set.
 */
async function assertCanRemoveActiveAdmin(actorId: string): Promise<void> {
	const [actor, activeAdmins] = await Promise.all([
		User.findById(actorId).select('role isActive').lean(),
		User.countDocuments({ role: 'Admin', isActive: { $ne: false } }),
	]);
	if (activeAdmins <= 1) throw lastAdminError();
	if (!actor || actor.role !== 'Admin' || actor.isActive === false) {
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'এই কাজের অনুমতি আপনার নেই।',
			true,
			true,
			'FORBIDDEN',
		);
	}
}

function staffUserData(user: {
	_id: unknown;
	name: string;
	email: string;
	role: string;
	isActive?: boolean;
	createdAt: Date;
	lastLoginAt?: Date | null;
}) {
	return {
		id: String(user._id),
		name: user.name,
		email: user.email,
		role: user.role,
		isActive: user.isActive !== false,
		createdAt: user.createdAt.toISOString(),
		lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
	};
}

/**
 * Update user role (ADMIN only). Demoting an active Admin runs under
 * the last-active-Admin guard (see withAdminGuard); the count is
 * ACTIVE Admins only, so inactive Admin rows never satisfy the
 * invariant. A no-op role change neither revokes tokens nor audits.
 */
export async function updateUserRole(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	if (!Types.ObjectId.isValid(String(id))) throw userNotFound();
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

	if (role !== 'Admin' && String(id) === actor.user!.id) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'নিজের ভূমিকা নিজে পরিবর্তন করা যাবে না।',
			true,
			true,
			'SELF_ROLE_CHANGE',
		);
	}

	const apply = async () => {
		const target = await User.findById(id).select('role isActive');
		if (!target) throw userNotFound();
		const fromRole = target.role;
		if (fromRole === role) {
			const current = await User.findById(id).select('-password');
			if (!current) throw userNotFound();
			return { user: current, fromRole, changed: false };
		}
		if (
			fromRole === 'Admin' &&
			role !== 'Admin' &&
			target.isActive !== false
		) {
			await assertCanRemoveActiveAdmin(actor.user!.id);
		}
		// Bump tokenVersion so tokens issued under the old role die now.
		const user = await User.findByIdAndUpdate(
			id,
			{ role, $inc: { tokenVersion: 1 } },
			{ new: true, runValidators: true },
		).select('-password');
		if (!user) throw userNotFound();
		return { user, fromRole, changed: true };
	};

	// Every demotion runs under the lock (not just ones whose pre-read
	// already shows an active Admin): apply() re-reads the target
	// inside, so a concurrent promotion cannot reopen the race.
	// Promotions only add Admins and skip the lock.
	const { user, fromRole, changed } =
		role !== 'Admin' ? await withAdminGuard(apply) : await apply();

	if (changed) {
		await writeAuditLog({
			userId: actor.user!.id,
			action: 'user:role_change',
			targetType: 'user',
			targetId: user._id.toString(),
			details: { role, fromRole, toRole: role },
			ipAddress: actor.ipAddress,
			userAgent: actor.userAgent,
		});
	}

	return { data: staffUserData(user) };
}

const updateUserActiveSchema = z.object({ isActive: z.boolean() }).strict();

/**
 * Activate/deactivate a staff account (Admin only). Deactivation bumps
 * tokenVersion so live tokens die immediately. Guards: cannot
 * deactivate yourself or the last active Admin — the latter under the
 * same serialised guard as demotion, so a concurrent demote +
 * deactivate pair cannot jointly reach zero active Admins either.
 * A no-op toggle neither revokes tokens nor audits.
 */
export async function updateUserActive(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	if (!Types.ObjectId.isValid(String(id))) throw userNotFound();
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

	const apply = async () => {
		const target = await User.findById(id).select('role isActive');
		if (!target) throw userNotFound();
		const fromIsActive = target.isActive !== false;
		if (fromIsActive === isActive) {
			const current = await User.findById(id).select('-password');
			if (!current) throw userNotFound();
			return { user: current, fromIsActive, changed: false };
		}
		if (!isActive && target.role === 'Admin' && fromIsActive) {
			await assertCanRemoveActiveAdmin(actor.user!.id);
		}
		const user = await User.findByIdAndUpdate(
			id,
			isActive ? { isActive } : { isActive, $inc: { tokenVersion: 1 } },
			{ new: true, runValidators: true },
		).select('-password');
		if (!user) throw userNotFound();
		return { user, fromIsActive, changed: true };
	};

	// Every deactivation runs under the lock for the same reason as
	// demotion; reactivation only adds active staff and skips it.
	const { user, fromIsActive, changed } = !isActive
		? await withAdminGuard(apply)
		: await apply();

	if (changed) {
		await writeAuditLog({
			userId: actor.user!.id,
			action: isActive ? 'user:activate' : 'user:deactivate',
			targetType: 'user',
			targetId: user._id.toString(),
			details: { isActive, fromIsActive, toIsActive: isActive },
			ipAddress: actor.ipAddress,
			userAgent: actor.userAgent,
		});
	}

	return { data: staffUserData(user) };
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
			{ 'details.name': regex },
			{ 'details.nameBn': regex },
			{ 'details.candidateName': regex },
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
			.sort({ createdAt: -1, _id: -1 })
			.skip(skip)
			.limit(limit)
			.lean(),
		AuditLog.countDocuments(filters),
	]);

	const bnEnum = (map: Record<string, string>, value: unknown): string =>
		typeof value === 'string' && map[value] ? map[value] : '';
	const VERIFICATION_BN: Record<string, string> = {
		unverified: 'যাচাই হয়নি',
		evidence_attached: 'প্রমাণ সংযুক্ত',
		cross_checked: 'একাধিক সূত্রে যাচাই',
		official_record: 'সরকারি নথিভুক্ত',
	};
	const STATUS_BN: Record<string, string> = {
		published: 'প্রকাশিত', resolved: 'নিষ্পত্তি', removed: 'অপসারিত',
		rejected: 'প্রত্যাখ্যাত', pending: 'অপেক্ষমাণ', under_review: 'পর্যালোচনায়',
		needs_info: 'তথ্য প্রয়োজন', awaiting_redaction: 'রিডাকশনের অপেক্ষায়',
		archived: 'আর্কাইভ', draft: 'খসড়া', upheld: 'আপিল গৃহীত',
		dismissed: 'খারিজ', reviewed: 'পর্যালোচিত', actioned: 'ব্যবস্থা নেওয়া হয়েছে',
		open: 'খোলা', hidden: 'নাম গোপন', approved: 'নাম প্রকাশ অনুমোদিত',
		redacted: 'নাম আড়াল করা',
	};
	const REPORT_ACTION_BN: Record<string, string> = {
		remove: 'নথি অপসারণ', redact_review: 'রিডাকশন পর্যালোচনা', none: 'নথিতে কোনো প্রভাব নয়',
	};

	function getAuditSummary(action: string, rawDetails: unknown): string {
		const details = (rawDetails ?? {}) as Record<string, unknown>;
		const display = displayAction(action);
		switch (display) {
			case 'report.publish':
				return `নথি প্রকাশ করা হয়েছে${bnEnum(VERIFICATION_BN, details.verificationLevel) ? ` (যাচাই স্তর: ${bnEnum(VERIFICATION_BN, details.verificationLevel)})` : ''}`;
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
				return `নথির অবস্থা বদলেছে: ${bnEnum(STATUS_BN, details.from)} → ${bnEnum(STATUS_BN, details.to)}`;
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
						? ` — নথির উপর প্রভাব: ${bnEnum(REPORT_ACTION_BN, details.reportAction ?? 'none')}${effect ? ` (${bnEnum(STATUS_BN, effect.from)} → ${bnEnum(STATUS_BN, effect.to)})` : ''}`
						: '';
				return `আপিলের সিদ্ধান্ত: ${bnEnum(STATUS_BN, details.status)}${effectText}`;
			}
			case 'flag.decision':
				return `ফ্ল্যাগের সিদ্ধান্ত: ${bnEnum(STATUS_BN, details.status)}`;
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
				return `ব্যক্তির নামের দৃশ্যমানতা বদলেছে: ${bnEnum(STATUS_BN, details.to ?? details.nameVisibility)}`;
			case 'evidence.upload':
				return 'প্রমাণ আপলোড হয়েছে';
			case 'evidence.verify':
				return 'প্রমাণ যাচাই/দৃশ্যমানতা বদলেছে';
			case 'evidence.delete':
				return 'প্রমাণ মোছা হয়েছে';
			case 'auth.login':
				return 'স্টাফ লগইন করেছেন';
			case 'auth.login_failed':
				return 'ব্যর্থ লগইন চেষ্টা';
			case 'auth.logout':
				return 'স্টাফ লগআউট করেছেন';
			case 'institution.candidate_link':
				return `candidate নাম বিদ্যমান প্রতিষ্ঠানে যুক্ত হয়েছে${details.linkedReports ? ` (${details.linkedReports}টি রিপোর্ট)` : ''}`;
			case 'institution.candidate_dismiss':
				return 'candidate প্রতিষ্ঠান-নাম বাতিল করা হয়েছে';
			case 'person.candidate_link':
				return 'candidate নাম বিদ্যমান ব্যক্তি-রেকর্ডে যুক্ত হয়েছে';
			case 'person.candidate_dismiss':
				return 'candidate ব্যক্তি-নাম বাতিল করা হয়েছে';
			default:
				return 'স্টাফ কার্যক্রম রেকর্ড হয়েছে';
		}
	}


	// Human-readable target identity (case ID / name), batch-resolved so the
	// UI never has to show a raw Mongo ID. Deleted targets fall back to
	// whatever identity was snapshotted in `details` at write time.
	const validIds = (type: string) =>
		logs
			.filter((l) => l.targetType === type && Types.ObjectId.isValid(l.targetId))
			.map((l) => l.targetId);
	const detailReportIds = logs
		.map((l) => (l.details as Record<string, unknown> | undefined)?.reportId)
		.filter((v): v is string => typeof v === 'string' && Types.ObjectId.isValid(v));
	const [appealRows, flagRows, evidenceRows, responseRows, instRows, personRows, userRows] =
		await Promise.all([
			Appeal.find({ _id: { $in: validIds('appeal') } }).select('reportId caseId').lean(),
			Flag.find({ _id: { $in: validIds('flag') } }).select('reportId caseId').lean(),
			Evidence.find({ _id: { $in: validIds('evidence') } }).select('reportId originalName').lean(),
			InstitutionResponse.find({ _id: { $in: validIds('institution_response') } }).select('reportId').lean(),
			Institution.find({ _id: { $in: validIds('institution') } }).select('nameBn slug').lean(),
			Person.find({ _id: { $in: validIds('person') } }).select('name slug').lean(),
			User.find({ _id: { $in: validIds('user') } }).select('name email').lean(),
		]);
	const parentReportId = new Map<string, string>();
	const parentCaseId = new Map<string, string>();
	for (const row of [...appealRows, ...flagRows, ...evidenceRows, ...responseRows]) {
		parentReportId.set(String(row._id), String(row.reportId));
		const cid = (row as { caseId?: string }).caseId;
		if (cid) parentCaseId.set(String(row._id), cid);
	}
	const reportIds = [...new Set([...validIds('report'), ...detailReportIds, ...parentReportId.values()])];
	const reportRows = reportIds.length
		? await Report.find({ _id: { $in: reportIds } }).select('caseId').lean()
		: [];
	const caseIdByReportId = new Map(reportRows.map((r) => [String(r._id), r.caseId]));
	const instById = new Map(instRows.map((r) => [String(r._id), r]));
	const personById = new Map(personRows.map((r) => [String(r._id), r]));
	const userById = new Map(userRows.map((r) => [String(r._id), r]));

	function resolveTarget(log: (typeof logs)[number]) {
		const details = (log.details ?? {}) as Record<string, unknown>;
		const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
		const reportId =
			log.targetType === 'report'
				? log.targetId
				: (parentReportId.get(log.targetId) ?? str(details.reportId));
		const caseId =
			(reportId ? caseIdByReportId.get(reportId) : undefined) ??
			parentCaseId.get(log.targetId) ??
			str(details.caseId);
		let label: string | undefined;
		let slug: string | undefined;
		switch (log.targetType) {
			case 'report':
			case 'appeal':
			case 'flag':
			case 'evidence':
			case 'institution_response':
				label = caseId ? `কেস ${caseId}` : undefined;
				break;
			case 'institution': {
				const row = instById.get(log.targetId);
				label = row?.nameBn ?? str(details.nameBn) ?? str(details.candidateName);
				slug = row?.slug ?? str(details.slug);
				break;
			}
			case 'person': {
				const row = personById.get(log.targetId);
				label = row?.name ?? str(details.name) ?? str(details.candidateName);
				slug = row?.slug ?? str(details.slug);
				break;
			}
			case 'user': {
				const row = userById.get(log.targetId);
				label = row ? `${row.name} (${row.email})` : str(details.email);
				break;
			}
		}
		return {
			type: log.targetType,
			id: log.targetId,
			label: label ?? null,
			caseId: caseId ?? null,
			reportId: reportId ?? null,
			slug: slug ?? null,
		};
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
			target: resolveTarget(log),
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

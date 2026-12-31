import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import { verifyToken } from '@/modules/auth/auth.utils';
import User from '@/modules/users/user.model';

export type { AuthUser } from '@/shared/lib/serviceContext';
import type { AuthUser } from '@/shared/lib/serviceContext';

export interface AuthRequest extends Request {
	user?: AuthUser;
}

/**
 * Authentication re-reads the user from the database on every request:
 * - deleted users' tokens stop working immediately,
 * - role changes apply at once (the DB role wins over the token claim),
 * - deactivated (isActive=false) staff are rejected,
 * - tokenVersion mismatch (logout / password / role change /
 *   deactivation) revokes the token before its expiry.
 */

function bearerToken(req: Request): string | null {
	const authHeader = req.headers.authorization;
	if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
	const token = authHeader.slice('Bearer '.length).trim();
	return token || null;
}

function authError(code: string, message: string): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.UNAUTHORIZED,
		message,
		true,
		true,
		code,
	);
}

/** Resolve a bearer token to the current DB user, or throw ApiError. */
async function resolveTokenUser(token: string): Promise<AuthUser> {
	let decoded;
	try {
		decoded = verifyToken(token);
	} catch (err) {
		if (err instanceof jwt.TokenExpiredError) {
			throw authError(
				'TOKEN_EXPIRED',
				'সেশনের মেয়াদ শেষ হয়েছে। আবার লগইন করুন।',
			);
		}
		throw authError('INVALID_TOKEN', 'লগইন তথ্য সঠিক নয়। আবার লগইন করুন।');
	}

	if (!Types.ObjectId.isValid(decoded.id as string)) {
		throw authError('INVALID_TOKEN', 'লগইন তথ্য সঠিক নয়। আবার লগইন করুন।');
	}
	const user = await User.findById(decoded.id)
		.select('name email role isActive +tokenVersion')
		.lean();
	if (!user) {
		throw authError('INVALID_TOKEN', 'লগইন তথ্য সঠিক নয়। আবার লগইন করুন।');
	}
	if (user.isActive === false) {
		throw authError(
			'ACCOUNT_INACTIVE',
			'এই অ্যাকাউন্টটি নিষ্ক্রিয় করা হয়েছে। অ্যাডমিনের সঙ্গে যোগাযোগ করুন।',
		);
	}
	if ((user.tokenVersion ?? 0) !== decoded.tv) {
		throw authError(
			'TOKEN_REVOKED',
			'সেশনটি বাতিল হয়েছে। আবার লগইন করুন।',
		);
	}
	return {
		id: String(user._id),
		role: user.role,
		name: user.name,
		email: user.email,
	};
}

export const authenticate = async (
	req: Request,
	_res: Response,
	next: NextFunction,
): Promise<void> => {
	const token = bearerToken(req);
	if (!token) {
		next(authError('AUTH_REQUIRED', 'লগইন প্রয়োজন।'));
		return;
	}
	try {
		(req as AuthRequest).user = await resolveTokenUser(token);
		next();
	} catch (err) {
		next(err);
	}
};

/**
 * Optional auth for mixed public/staff endpoints. A missing, invalid,
 * expired or revoked token simply means "public view" — it never grants
 * staff access, and never errors the public request.
 */
export const optionalAuth = async (
	req: Request,
	_res: Response,
	next: NextFunction,
): Promise<void> => {
	const token = bearerToken(req);
	if (!token) {
		next();
		return;
	}
	try {
		(req as AuthRequest).user = await resolveTokenUser(token);
	} catch (err) {
		if (!(err instanceof ApiError)) {
			// Infrastructure failure (e.g. DB down): do not silently
			// downgrade a staff request to public and mask the outage.
			next(err);
			return;
		}
		// Invalid/expired/revoked token: continue as public.
	}
	next();
};

export type Capability =
	| 'report:review'
	| 'report:redact'
	| 'report:publish'
	| 'report:remove'
	| 'flag:handle'
	| 'appeal:handle'
	| 'institution:read'
	| 'institution:write'
	| 'person:read'
	| 'person:write'
	| 'user:read'
	| 'user:write'
	| 'audit:read'
	| 'stats:read'
	| 'settings:write';

const MODERATOR_CAPABILITIES: Capability[] = [
	'report:review',
	'report:redact',
	'report:publish',
	'flag:handle',
	'appeal:handle',
	'institution:read',
	'person:read',
	'stats:read',
];

const ADMIN_CAPABILITIES: Capability[] = [
	'report:review',
	'report:redact',
	'report:publish',
	'report:remove',
	'flag:handle',
	'appeal:handle',
	'institution:read',
	'institution:write',
	'person:read',
	'person:write',
	'user:read',
	'user:write',
	'audit:read',
	'stats:read',
	'settings:write',
];

export function can(
	role: 'Admin' | 'Moderator',
	capability: Capability,
): boolean {
	const capabilities =
		role === 'Admin' ? ADMIN_CAPABILITIES : MODERATOR_CAPABILITIES;
	return capabilities.includes(capability);
}

export const authorize = (...capabilities: Capability[]) => {
	return (req: Request, _res: Response, next: NextFunction): void => {
		const authReq = req as AuthRequest;
		if (!authReq.user) {
			next(authError('AUTH_REQUIRED', 'লগইন প্রয়োজন।'));
			return;
		}
		const hasPermission = capabilities.every((cap) =>
			can(authReq.user!.role, cap),
		);
		if (!hasPermission) {
			next(
				new ApiError(
					Constants.HTTP_STATUS.FORBIDDEN,
					'এই কাজের অনুমতি আপনার নেই।',
					true,
					true,
					'FORBIDDEN',
				),
			);
			return;
		}
		next();
	};
};

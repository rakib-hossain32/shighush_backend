import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import User, { type IUser } from '@/models/user.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { generateToken } from '@/utils/auth.utils';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { strongPasswordSchema } from '@/validation/user.validation';
import { writeAuditLog } from '@/services/audit.service';

const loginSchema = z
	.object({
		email: z.string().trim().toLowerCase().email().max(254),
		password: z.string().min(1).max(128),
	})
	.strict();

const changePasswordSchema = z
	.object({
		currentPassword: z.string().min(1).max(128),
		newPassword: strongPasswordSchema,
	})
	.strict();

/**
 * Bcrypt hash of a random throwaway value. When the email does not exist we
 * still run a compare against this hash so response timing does not reveal
 * whether an account exists. It is not a credential for any account.
 */
const DUMMY_PASSWORD_HASH =
	'$2a$10$IF4vlxObw5HRFPYNNayzj.M54f8uQVW57o2Ve8DrJmEuYwQZ0RKiW';

function publicUser(user: IUser) {
	return {
		id: user._id.toString(),
		name: user.name,
		email: user.email,
		role: user.role,
		isActive: user.isActive !== false,
		lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
		createdAt: user.createdAt?.toISOString(),
	};
}

function validationError(error: z.ZodError): ApiError {
	return new ApiError(
		Constants.HTTP_STATUS.BAD_REQUEST,
		'দেওয়া তথ্য সঠিক নয়।',
		error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })),
		true,
		'VALIDATION_ERROR',
	);
}

/** POST /auth/login — inactive accounts get the same error as bad credentials. */
export const login = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const result = loginSchema.safeParse(req.body);
		if (!result.success) throw validationError(result.error);
		const { email, password } = result.data;

		const user = await User.findOne({ email }).select(
			'+password +tokenVersion',
		);
		const isMatch = user
			? await user.comparePassword(password)
			: await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
		if (!user || !isMatch || user.isActive === false) {
			throw new ApiError(
				Constants.HTTP_STATUS.UNAUTHORIZED,
				'ইমেইল বা পাসওয়ার্ড সঠিক নয়।',
				true,
				true,
				'INVALID_CREDENTIALS',
			);
		}

		user.lastLoginAt = new Date();
		await user.save();

		const token = generateToken({
			id: user._id.toString(),
			role: user.role,
			tv: user.tokenVersion ?? 0,
		});

		res.status(Constants.HTTP_STATUS.OK).json({
			success: true,
			data: { user: publicUser(user), token },
		});
	} catch (err) {
		next(err);
	}
};

/** GET /auth/me — the authenticated staff profile (DB-fresh). */
export const me = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const authReq = req as AuthRequest;
		const user = await User.findById(authReq.user!.id);
		if (!user) {
			throw new ApiError(
				Constants.HTTP_STATUS.UNAUTHORIZED,
				'লগইন তথ্য সঠিক নয়। আবার লগইন করুন।',
				true,
				true,
				'INVALID_TOKEN',
			);
		}
		res.json({ success: true, data: { user: publicUser(user) } });
	} catch (err) {
		next(err);
	}
};

/**
 * POST /auth/logout — revokes every token issued to this user by
 * bumping tokenVersion (there is no server-side session to delete).
 */
export const logout = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const authReq = req as AuthRequest;
		await User.updateOne(
			{ _id: authReq.user!.id },
			{ $inc: { tokenVersion: 1 } },
		);
		res.json({
			success: true,
			data: null,
			message: 'লগআউট হয়েছে।',
		});
	} catch (err) {
		next(err);
	}
};

/**
 * PATCH /auth/password — verifies the current password, enforces the
 * strong-password policy, revokes all existing tokens and returns a
 * fresh token for the current session.
 */
export const changePassword = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const authReq = req as AuthRequest;
		const parsed = changePasswordSchema.safeParse(req.body);
		if (!parsed.success) throw validationError(parsed.error);
		const { currentPassword, newPassword } = parsed.data;
		if (currentPassword === newPassword) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'নতুন পাসওয়ার্ড আগেরটির থেকে আলাদা হতে হবে।',
				true,
				true,
				'VALIDATION_ERROR',
			);
		}

		const user = await User.findById(authReq.user!.id).select(
			'+password +tokenVersion',
		);
		if (!user || !(await user.comparePassword(currentPassword))) {
			throw new ApiError(
				Constants.HTTP_STATUS.UNAUTHORIZED,
				'বর্তমান পাসওয়ার্ড সঠিক নয়।',
				true,
				true,
				'INVALID_CREDENTIALS',
			);
		}

		user.password = newPassword;
		user.tokenVersion = (user.tokenVersion ?? 0) + 1;
		await user.save();

		await writeAuditLog({
			userId: user._id.toString(),
			action: 'user:password_change',
			targetType: 'user',
			targetId: user._id.toString(),
			details: {},
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		const token = generateToken({
			id: user._id.toString(),
			role: user.role,
			tv: user.tokenVersion,
		});
		res.json({
			success: true,
			data: { user: publicUser(user), token },
			message: 'পাসওয়ার্ড বদলানো হয়েছে। অন্য সব সেশন বাতিল হয়েছে।',
		});
	} catch (err) {
		next(err);
	}
};

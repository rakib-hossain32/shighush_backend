import { Request, Response, NextFunction } from 'express';
import * as userService from '@/services/user.service';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { createUserSchema } from '@/validation/user.validation';
import { writeAuditLog } from '@/services/audit.service';
import { paginationMeta, parsePagination } from '@/utils/pagination';
import { AuthRequest } from '@/middlewares/auth.middleware';

/**
 * Staff user management. Both endpoints require an authenticated Admin
 * (enforced in routes/user.routes.ts via authenticate + authorize).
 * There is no public registration or public staff list.
 */
export const getAllUsers = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { page, limit } = parsePagination(req);
		const { users, total } = await userService.listUsers(page, limit);
		res.status(Constants.HTTP_STATUS.OK).json({
			success: true,
			data: users,
			meta: paginationMeta(page, limit, total),
		});
	} catch (err) {
		next(err);
	}
};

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
				'দেওয়া তথ্য সঠিক নয়।',
				result.error.errors.map((e) => ({
					field: e.path.join('.'),
					message: e.message,
				})),
				true,
				'VALIDATION_ERROR',
			);
		}

		const user = await userService.createUser(result.data);

		await writeAuditLog({
			userId: authReq.user!.id,
			action: 'user:create',
			targetType: 'user',
			targetId: user.id,
			details: { email: user.email, role: user.role },
			ipAddress: req.ip,
			userAgent: req.get('user-agent'),
		});

		res.status(Constants.HTTP_STATUS.CREATED).json({
			success: true,
			data: user,
		});
	} catch (err) {
		next(err);
	}
};

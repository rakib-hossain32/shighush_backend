import { Request, Response, NextFunction } from 'express';
import { ZodSchema, ZodError } from 'zod';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';

/**
 * Generic route-level Zod validation middleware.
 *
 * Usage:
 *   router.post('/reports', validate(createReportSchema), createReport);
 *
 * On failure the error is forwarded to the central error handler, which
 * responds with the consistent envelope:
 *   { success: false, message, error: { code: 'VALIDATION_ERROR', message,
 *     details: [{ field, message }] } }
 */
export function validate<T>(schema: ZodSchema<T>) {
	return (req: Request, _res: Response, next: NextFunction): void => {
		const result = schema.safeParse(req.body);

		if (!result.success) {
			const errors = (result.error as ZodError).errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			}));
			next(
				new ApiError(
					Constants.HTTP_STATUS.BAD_REQUEST,
					'দেওয়া তথ্য সঠিক নয়।',
					errors,
					true,
					'VALIDATION_ERROR',
				),
			);
			return;
		}

		// Attach parsed & coerced data so controllers don't re-parse
		(req as Request & { validated: T }).validated = result.data;
		next();
	};
}

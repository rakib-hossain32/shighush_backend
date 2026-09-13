import { Request, Response, NextFunction } from 'express';
import { ZodSchema, ZodError } from 'zod';
import { Constants } from '@/config/constants';

/**
 * Generic route-level Zod validation middleware.
 *
 * Usage:
 *   router.post('/reports', validate(createReportSchema), createReport);
 *
 * On failure returns 400 with:
 *   { success: false, errors: [{ field: string, message: string }] }
 */
export function validate<T>(schema: ZodSchema<T>) {
	return (req: Request, res: Response, next: NextFunction): void => {
		const result = schema.safeParse(req.body);

		if (!result.success) {
			const errors = (result.error as ZodError).errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			}));

			const summary = errors.map((e) => `${e.field}: ${e.message}`).join('; ');

			res.status(Constants.HTTP_STATUS.BAD_REQUEST).json({
				success: false,
				message: `Validation failed: ${summary}`,
				errors,
			});
			return;
		}

		// Attach parsed & coerced data so controllers don't re-parse
		(req as Request & { validated: T }).validated = result.data;
		next();
	};
}

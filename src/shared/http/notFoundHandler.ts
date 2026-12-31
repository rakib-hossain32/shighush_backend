import { Request, Response, NextFunction } from 'express';
import ApiError from '@/shared/errors/ApiError';
import { Constants } from '@/shared/config/constants';

export const notFoundHandler = (
	_req: Request,
	_res: Response,
	next: NextFunction,
) => {
	// Deliberately do not echo the requested URL back: it may contain
	// sensitive query parameters.
	next(
		new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'চাওয়া ঠিকানাটি পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		),
	);
};

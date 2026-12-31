import { Request, Response, NextFunction } from 'express';
import { connectDatabase, isDatabaseConnected } from '@/shared/config/database';
import ApiError from '@/shared/errors/ApiError';
import { Constants } from '@/shared/config/constants';

/**
 * Ensure the (cached) DB connection is up before API handlers run.
 *
 * This is NOT a per-request reconnect: when the connection is healthy it
 * is a single readyState check. Only a cold/disconnected process awaits
 * the shared cached connection promise. Health endpoints are mounted
 * before this middleware so liveness/readiness can report a DB outage
 * instead of being blocked by it.
 */
export async function ensureDatabase(
	_req: Request,
	_res: Response,
	next: NextFunction,
): Promise<void> {
	if (isDatabaseConnected()) {
		next();
		return;
	}
	try {
		await connectDatabase();
		next();
	} catch {
		next(
			new ApiError(
				Constants.HTTP_STATUS.SERVICE_UNAVAILABLE,
				'সেবাটি সাময়িকভাবে অনুপলব্ধ। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
				true,
				true,
				'DATABASE_UNAVAILABLE',
			),
		);
	}
}

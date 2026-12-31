import '../src/shared/config/env';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import app from '../src/app';
import { connectDatabase, isDatabaseConnected } from '../src/shared/config/database';

/**
 * Vercel serverless handler.
 *
 * Warm invocations reuse the cached MongoDB connection (see
 * src/shared/config/database.ts); only a cold start awaits it. If the DB is
 * unreachable we still hand the request to Express so liveness answers
 * and API routes return an honest 503 envelope instead of hanging.
 */
export default async function handler(
	req: VercelRequest,
	res: VercelResponse,
): Promise<void> {
	if (!isDatabaseConnected()) {
		try {
			await connectDatabase();
		} catch {
			// Logged in connectDatabase; ensureDatabase/health report it.
		}
	}
	app(req, res);
}

import type { VercelRequest, VercelResponse } from '@vercel/node';

// Import the compiled output (dist/) rather than src/: the source uses the
// "@/..." path alias, which tsc-alias rewrites during `vercel-build`, while
// @vercel/node's own TypeScript compilation of api/ + src/ does not resolve
// the alias at runtime (FUNCTION_INVOCATION_FAILED: Cannot find module
// '@/shared/config/env').
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('../dist/shared/config/env');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = require('../dist/app').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { connectDatabase, isDatabaseConnected } = require('../dist/shared/config/database');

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

import { Request, Response, NextFunction } from 'express';
import * as trackService from '@/modules/reports/track.service';
import { sendResult } from '@/shared/http/respond';

/**
 * Thin HTTP layer. The secret token is accepted ONLY via the
 * X-Report-Token header (or a JSON body field) — never a query
 * parameter, because query strings are logged. See track.service.
 */
function tokenFrom(req: Request): string | undefined {
	const body = req.body as
		{ token?: unknown; secretToken?: unknown } | undefined;
	return (
		req.get('x-report-token') ||
		(typeof body?.token === 'string' ? body.token : undefined) ||
		(typeof body?.secretToken === 'string' ? body.secretToken : undefined)
	);
}

export const trackCase = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await trackService.trackCase(
				String(req.params.caseId ?? ''),
				tokenFrom(req),
			),
		);
	} catch (err) {
		next(err);
	}
};

/** Reporter reply / additional information, token-authenticated. */
export const replyToCase = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await trackService.replyToCase(
				String(req.params.caseId ?? ''),
				tokenFrom(req),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

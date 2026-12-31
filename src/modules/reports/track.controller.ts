import { Request, Response, NextFunction } from 'express';
import * as trackService from '@/modules/reports/track.service';
import { sendResult } from '@/shared/http/respond';

/**
 * Thin HTTP layer. The secret token is accepted ONLY via the
 * X-Report-Token header (or a JSON body field) — never a query
 * parameter, because query strings are logged. See track.service.
 */
export const trackCase = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const body = req.body as
			{ token?: unknown; secretToken?: unknown } | undefined;
		const token =
			req.get('x-report-token') ||
			(typeof body?.token === 'string' ? body.token : undefined) ||
			(typeof body?.secretToken === 'string'
				? body.secretToken
				: undefined);
		sendResult(
			res,
			await trackService.trackCase(
				String(req.params.caseId ?? ''),
				token,
			),
		);
	} catch (err) {
		next(err);
	}
};

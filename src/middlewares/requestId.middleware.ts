import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Attach a request id to every request for log correlation.
 * A caller-supplied X-Request-Id is honoured only when it is a short,
 * safe token (no log injection); otherwise a UUID is generated.
 * The id is echoed in the X-Request-Id response header and included in
 * error envelopes.
 */
export function requestId(req: Request, res: Response, next: NextFunction): void {
	const incoming = req.get('x-request-id')?.trim();
	req.id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
	res.setHeader('X-Request-Id', req.id);
	next();
}

import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import config from '@/shared/config/environment';

/**
 * Trusted-proxy client-IP forwarding for rate limiting.
 *
 * The frontend calls this API server-side, so without this every visitor
 * shares the frontend server's IP in rate-limit buckets. Design:
 *
 *  - The frontend SERVER (never the browser) sends two headers:
 *      X-Shighush-Proxy-Secret: <TRUSTED_PROXY_SECRET>
 *      X-Shighush-Client-IP:    <real visitor IP>
 *  - The forwarded IP is honoured ONLY when the secret matches
 *    (timing-safe compare) AND the value is a syntactically valid IP.
 *  - Without TRUSTED_PROXY_SECRET configured, the headers are ignored
 *    entirely — a direct caller cannot spoof another visitor's bucket,
 *    and cannot evade limits by inventing IPs.
 *  - req.ip (Express, honouring TRUST_PROXY for the deployment's own
 *    reverse proxy) remains the fallback key.
 */

export interface ClientIdentityRequest extends Request {
	clientIp?: string;
}

function secretMatches(presented: string | undefined): boolean {
	const expected = config.trustedProxySecret;
	if (!expected || !presented) return false;
	// Hash both sides so timingSafeEqual always compares equal lengths.
	const a = createHash('sha256').update(presented).digest();
	const b = createHash('sha256').update(expected).digest();
	return timingSafeEqual(a, b);
}

export function clientIdentity(
	req: Request,
	_res: Response,
	next: NextFunction,
): void {
	const forwarded = req.get('x-shighush-client-ip')?.trim();
	if (
		forwarded &&
		isIP(forwarded) !== 0 &&
		secretMatches(req.get('x-shighush-proxy-secret'))
	) {
		(req as ClientIdentityRequest).clientIp = forwarded;
	}
	next();
}

/** Rate-limit bucket key: trusted forwarded IP when present, else req.ip. */
export function rateLimitKey(req: Request): string {
	return (req as ClientIdentityRequest).clientIp ?? req.ip ?? 'unknown';
}

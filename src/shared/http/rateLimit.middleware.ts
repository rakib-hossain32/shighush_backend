import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { rateLimitKey } from '@/shared/http/clientIdentity.middleware';
import config from '@/shared/config/environment';

const rateLimitMessage = {
	success: false,
	message: 'অনেক বেশি চেষ্টা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
	error: {
		code: 'RATE_LIMITED',
		message: 'অনেক বেশি চেষ্টা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
	},
};

export interface RateLimiterOptions {
	windowMs: number;
	max: number;
	skipSuccessfulRequests?: boolean;
	keyGenerator?: (req: Request) => string;
	/** Health/liveness probes are never rate limited. */
	skipHealth?: boolean;
	/** Override the config kill switch (used by the rate-limit seam test). */
	disabled?: boolean;
}

/**
 * Single factory for every limiter (the testable seam): consistent
 * envelope, headers, per-visitor bucket key, and the test-only
 * RATE_LIMIT_DISABLED switch (ignored in production, see config).
 */
export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
	return rateLimit({
		windowMs: options.windowMs,
		max: options.max,
		standardHeaders: true,
		legacyHeaders: false,
		skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
		keyGenerator:
			options.keyGenerator ??
			((req: Request) => ipKeyGenerator(rateLimitKey(req))),
		skip: (req: Request) =>
			(options.disabled ?? config.rateLimitDisabled) ||
			(options.skipHealth === true &&
				(req.path === '/api/v1/health' ||
					req.path.startsWith('/api/v1/health/') ||
					req.path === '/')),
		message: rateLimitMessage,
	});
}

/**
 * Global limit. The frontend calls this API server-side, so all visitors
 * share one source IP — the global ceiling must stay generous; sensitive
 * endpoints get their own stricter limiters below.
 */
export const globalRateLimit = createRateLimiter({
	windowMs: 15 * 60 * 1000,
	max: 1000,
	skipHealth: true,
});

/**
 * Login brute-force protection, keyed by IP + email so one account being
 * attacked does not lock out every staff member behind the shared frontend
 * server IP. Successful logins do not count.
 */
export const loginRateLimit = createRateLimiter({
	windowMs: 15 * 60 * 1000,
	max: 20,
	skipSuccessfulRequests: true,
	keyGenerator: (req: Request) => {
		const email =
			typeof (req.body as { email?: unknown })?.email === 'string'
				? (req.body as { email: string }).email.trim().toLowerCase()
				: '';
		return `${ipKeyGenerator(rateLimitKey(req))}:${email}`;
	},
});

/** Password change / other sensitive authenticated actions. */
export const sensitiveRateLimit = createRateLimiter({
	windowMs: 15 * 60 * 1000,
	max: 20,
	skipSuccessfulRequests: true,
});

/** Evidence upload abuse protection. */
export const evidenceUploadRateLimit = createRateLimiter({
	windowMs: 60 * 60 * 1000,
	max: 60,
});

/** Tracking-token guessing protection. */
export const trackRateLimit = createRateLimiter({
	windowMs: 15 * 60 * 1000,
	max: 60,
});

/** Public appeal/flag submission abuse protection (per visitor bucket). */
export const publicSubmitRateLimit = createRateLimiter({
	windowMs: 60 * 60 * 1000,
	max: 10,
});

/** Public report submission abuse protection (per visitor bucket). */
export const reportSubmitRateLimit = createRateLimiter({
	windowMs: 60 * 60 * 1000,
	max: 60,
});

import '@/shared/config/env'; // Load env first

/**
 * Central, validated configuration.
 *
 * Fail-fast policy: security-critical configuration (JWT_SECRET) has NO
 * fallback. If it is missing or too short the process refuses to start,
 * instead of silently signing/verifying tokens with a guessable secret.
 * The secret value itself is never logged or included in error messages.
 */

const MIN_JWT_SECRET_LENGTH = 32;

function requireJwtSecret(): string {
	const secret = process.env.JWT_SECRET?.trim();
	if (!secret) {
		throw new Error(
			'FATAL: JWT_SECRET environment variable is not set. ' +
				`Set JWT_SECRET to a random value of at least ${MIN_JWT_SECRET_LENGTH} characters ` +
				'(the same value must be configured on the frontend) and restart.',
		);
	}
	if (secret.length < MIN_JWT_SECRET_LENGTH) {
		throw new Error(
			`FATAL: JWT_SECRET is too short (minimum ${MIN_JWT_SECRET_LENGTH} characters). ` +
				'Set a longer random JWT_SECRET (the same value must be configured on the frontend) and restart.',
		);
	}
	return secret;
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

/**
 * CORS allowlist. CLIENT_URL may contain several comma-separated origins.
 * In production there is deliberately no implicit localhost default: if
 * CLIENT_URL is unset, no browser origin is allowed (server-to-server calls
 * without an Origin header still work).
 */
function parseClientUrls(): string[] {
	const raw = process.env.CLIENT_URL?.trim();
	if (raw) {
		return raw
			.split(',')
			.map((origin) => origin.trim().replace(/\/$/, ''))
			.filter(Boolean);
	}
	return isProduction ? [] : ['http://localhost:3000'];
}

/** TRUST_PROXY: "true" | "false" | hop count (e.g. "1"). Default off. */
function parseTrustProxy(): boolean | number {
	const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
	if (!raw || raw === 'false' || raw === '0') return false;
	if (raw === 'true') return true;
	const hops = Number.parseInt(raw, 10);
	return Number.isNaN(hops) ? false : hops;
}

const clientUrls = parseClientUrls();

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
	const value = Number.parseInt(raw ?? '', 10);
	return Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

const config = {
	env: nodeEnv,
	port: parseInt(process.env.PORT || '4000', 10),
	host: process.env.HOST || 'localhost',
	clientUrls,
	/** First configured client origin (kept for existing callers). */
	clientUrl: clientUrls[0] ?? '',
	logLevel: process.env.LOG_LEVEL || 'info',
	mongodbUri:
		process.env.MONGODB_URI || 'mongodb://localhost:27017/shighush',
	/** Mongo connection pool bounds (serverless-safe defaults). */
	db: {
		maxPoolSize: parsePositiveInt(process.env.MONGODB_MAX_POOL_SIZE, 10, 50),
		minPoolSize: 0,
		serverSelectionTimeoutMs: parsePositiveInt(
			process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
			5000,
			30000,
		),
		connectTimeoutMs: parsePositiveInt(
			process.env.MONGODB_CONNECT_TIMEOUT_MS,
			10000,
			60000,
		),
		socketTimeoutMs: parsePositiveInt(
			process.env.MONGODB_SOCKET_TIMEOUT_MS,
			45000,
			120000,
		),
	},
	/**
	 * Rate-limit kill switch for automated tests/local load checks only.
	 * It is ignored in production so it can never weaken a live deployment.
	 */
	rateLimitDisabled:
		process.env.RATE_LIMIT_DISABLED === 'true' && !isProduction,
	/** Single source of truth for JWT signing AND verification. */
	jwtSecret: requireJwtSecret(),
	jwtExpiresIn: process.env.JWT_EXPIRES_IN || '1d',
	/** When set, evidence files are stored on Cloudinary. Never logged. */
	cloudinaryUrl: process.env.CLOUDINARY_URL?.trim() || undefined,
	trustProxy: parseTrustProxy(),
	/**
	 * Shared secret the trusted frontend server presents when forwarding the
	 * real visitor IP for rate limiting (see clientIdentity middleware).
	 * Unset = forwarded-IP headers are ignored entirely. Never logged.
	 */
	trustedProxySecret: process.env.TRUSTED_PROXY_SECRET?.trim() || undefined,
	/** Public frontend origin used in notification links. */
	frontendUrl: (process.env.FRONTEND_URL?.trim() || clientUrls[0] || '').replace(/\/$/, ''),
	/** Mail: Resend (RESEND_API_KEY) OR SMTP (SMTP_HOST/PORT/USER/PASS). */
	mail: {
		resendApiKey: process.env.RESEND_API_KEY?.trim() || undefined,
		fromEmail: process.env.FROM_EMAIL?.trim() || 'noreply@shighush.com',
		adminEmail: process.env.ADMIN_EMAIL?.trim().toLowerCase() || undefined,
		smtpHost: process.env.SMTP_HOST?.trim() || undefined,
		smtpPort: parseInt(process.env.SMTP_PORT || '587', 10),
		smtpSecure: process.env.SMTP_SECURE?.trim().toLowerCase() === 'true',
		smtpUser: process.env.SMTP_USER?.trim() || undefined,
		smtpPass: process.env.SMTP_PASS || undefined,
	},
	isDevelopment: nodeEnv === 'development',
	isProduction,
	isTest: nodeEnv === 'test',
} as const;

export default config;

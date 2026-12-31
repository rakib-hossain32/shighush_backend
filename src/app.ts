import '@/shared/config/env'; // Load env first
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';

import config from '@/shared/config/environment';
// Importing the database module applies global mongoose settings
// (bufferCommands off) before any model is compiled via the router.
import '@/shared/config/database';
import morganMiddleware from '@/shared/http/morgan.middleware';
import errorHandler from '@/shared/http/errorHandler';
import { notFoundHandler } from '@/shared/http/notFoundHandler';
import { globalRateLimit } from '@/shared/http/rateLimit.middleware';
import { clientIdentity } from '@/shared/http/clientIdentity.middleware';
import { requestId } from '@/shared/http/requestId.middleware';
import router from '@/routes';

const app: Application = express();

// Only trust proxy headers when explicitly configured (TRUST_PROXY), so
// req.ip / rate-limit keys cannot be spoofed via X-Forwarded-For.
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');

// Correlation id first so every log line/error can carry it.
app.use(requestId);

// Logging (query strings/headers are never logged — see morgan.middleware)
app.use(morganMiddleware);

// Security & Performance
app.use(helmet());
app.use(compression());
app.use(clientIdentity);
app.use(globalRateLimit);

// CORS: explicit origin allowlist from CLIENT_URL (comma-separated).
// Requests without an Origin header (server-to-server, e.g. the Next.js
// frontend calling this API) are allowed; unknown browser origins are not.
app.use(
	cors({
		origin: (origin, callback) => {
			if (!origin || config.clientUrls.includes(origin)) {
				callback(null, true);
			} else {
				callback(null, false);
			}
		},
		credentials: true,
	}),
);

// Body Parsing (evidence files go through multer, not the JSON parser)
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// NOTE: uploaded evidence is intentionally NOT served via express.static.
// Files are only available through the authorised
// GET /api/v1/evidence/:id/download endpoint.

// Root route: liveness/info only. It deliberately does NOT claim the
// service is "healthy" — database readiness lives at /api/v1/health/ready
// (and /api/v1/health), which fail when the DB is down.
app.get('/', (_req: Request, res: Response) => {
	res.status(200).json({
		success: true,
		data: {
			service: 'Shighush Backend API',
			status: 'ok',
			timestamp: new Date().toISOString(),
			endpoints: {
				health: '/api/v1/health',
				liveness: '/api/v1/health/live',
				readiness: '/api/v1/health/ready',
				auth: '/api/v1/auth',
				reports: '/api/v1/reports',
			},
		},
	});
});

// Routes (health is mounted inside the router before the DB guard)
app.use('/api/v1', router);

// Error Handling (404 first, then the 4-parameter error handler)
app.use(notFoundHandler);
app.use(errorHandler);

export default app;

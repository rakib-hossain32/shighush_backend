import '@/config/env'; // Load env first
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';

import config from '@/config/environment';
// Importing the database module applies global mongoose settings
// (bufferCommands off) before any model is compiled via the router.
import '@/config/database';
import morganMiddleware from '@/middlewares/morgan.middleware';
import errorHandler from '@/middlewares/errorHandler';
import { notFoundHandler } from '@/middlewares/notFoundHandler';
import { globalRateLimit } from '@/middlewares/rateLimit.middleware';
import { clientIdentity } from '@/middlewares/clientIdentity.middleware';
import { requestId } from '@/middlewares/requestId.middleware';
import router from '@/routes/index';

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

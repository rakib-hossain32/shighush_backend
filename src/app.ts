import '@/config/env'; // Load env first
import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';

import morganMiddleware from '@/middlewares/morgan.middleware';
import errorHandler from '@/middlewares/errorHandler';
import { notFoundHandler } from '@/middlewares/notFoundHandler';
import router from '@/routes/index';
import { connectDatabase } from '@/config/database';

const app: Application = express();

// Database Connection Middleware for Serverless
app.use(async (_req: Request, _res: Response, next: NextFunction) => {
	try {
		await connectDatabase();
	} catch {
		// Logged in connectDatabase
	}
	next();
});

// Logging
app.use(morganMiddleware);

// Security & Performance
app.use(helmet());
app.use(compression());
app.use(
	rateLimit({
		windowMs: 15 * 60 * 1000,
		max: 100,
		standardHeaders: true,
	}),
);

// CORS
app.use(
	cors({
		origin: process.env.CLIENT_URL || 'http://localhost:3000',
		credentials: true,
	}),
);

// Body Parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Root Route
app.get('/', (_req: Request, res: Response) => {
	res.status(200).json({
		success: true,
		service: 'Shighush Backend API',
		status: 'healthy',
		timestamp: new Date().toISOString(),
		endpoints: {
			health: '/api/v1/health',
			auth: '/api/v1/auth',
			reports: '/api/v1/reports',
		},
	});
});

// Routes
app.use('/api/v1', router);

// Error Handling
app.use(notFoundHandler);
app.use(errorHandler);

export default app;

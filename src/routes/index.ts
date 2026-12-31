import { Router, Request, Response } from 'express';
import userRoutes from './user.routes';
import authRoutes from './auth.routes';
import reportRoutes from './report.routes';
import institutionRoutes from './institution.routes';
import appealRoutes from './appeal.routes';
import flagRoutes from './flag.routes';
import personRoutes from './person.routes';
import adminRoutes from './admin.routes';
import evidenceRoutes from './evidence.routes';
import statisticsRoutes from './statistics.routes';
import { updateInstitutionResponse } from '@/controllers/institutionResponse.controller';
import { authenticate, authorize } from '@/middlewares/auth.middleware';
import { ensureDatabase } from '@/middlewares/database.middleware';
import { databaseState, pingDatabase } from '@/config/database';

const router = Router();

/**
 * Health endpoints (mounted before the DB guard so they can report an
 * outage instead of being blocked by it):
 *  GET /health/live  — liveness: process is up. Never touches the DB.
 *  GET /health/ready — readiness: 200 only when MongoDB answers a ping,
 *                      503 otherwise.
 *  GET /health       — readiness (same as /health/ready) for existing
 *                      monitors: it must NOT report healthy while the
 *                      database is down.
 */
router.get('/health/live', (_req: Request, res: Response) => {
	res.status(200).json({
		success: true,
		data: {
			status: 'ok',
			check: 'liveness',
			timestamp: new Date().toISOString(),
			service: 'Shighush API',
		},
	});
});

async function readiness(_req: Request, res: Response): Promise<void> {
	const dbUp = await pingDatabase();
	res.status(dbUp ? 200 : 503).json({
		success: dbUp,
		data: {
			status: dbUp ? 'healthy' : 'unhealthy',
			check: 'readiness',
			database: databaseState(),
			timestamp: new Date().toISOString(),
			service: 'Shighush API',
		},
		...(dbUp
			? {}
			: {
					message: 'সেবাটি সাময়িকভাবে অনুপলব্ধ।',
					error: {
						code: 'DATABASE_UNAVAILABLE',
						message: 'সেবাটি সাময়িকভাবে অনুপলব্ধ।',
					},
				}),
	});
}

router.get('/health/ready', readiness);
router.get('/health', readiness);

// Everything below needs the database. ensureDatabase is a readyState
// check when healthy; only a cold process awaits the cached connection.
router.use(ensureDatabase);

// Public routes
router.use('/auth', authRoutes);
router.use('/reports', reportRoutes);
router.use('/institutions', institutionRoutes);
router.use('/appeals', appealRoutes);
router.use('/flags', flagRoutes);
router.use('/people', personRoutes);
router.use('/statistics', statisticsRoutes);
router.use(evidenceRoutes); // Evidence has its own paths
router.patch(
	'/institution-responses/:id',
	authenticate,
	authorize('appeal:handle'),
	updateInstitutionResponse,
);

// Protected routes
router.use('/users', userRoutes);
router.use('/admin', adminRoutes);

export default router;

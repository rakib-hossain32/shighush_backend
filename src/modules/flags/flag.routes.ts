import { Router } from 'express';
import {
	createFlag,
	listFlags,
	getFlagById,
	updateFlagStatus,
} from '@/modules/flags/flag.controller';
import { authenticate, authorize } from '@/modules/auth/auth.middleware';
import { publicSubmitRateLimit } from '@/shared/http/rateLimit.middleware';

const router = Router();

// Public routes
router.post('/', publicSubmitRateLimit, createFlag);

// Protected routes
router.get(
	'/',
	authenticate,
	authorize('flag:handle'),
	listFlags
);

router.get(
	'/:id',
	authenticate,
	authorize('flag:handle'),
	getFlagById
);

router.patch(
	'/:id/status',
	authenticate,
	authorize('flag:handle'),
	updateFlagStatus
);

export default router;

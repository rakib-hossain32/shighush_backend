import { Router } from 'express';
import {
	createAppeal,
	listAppeals,
	getAppealById,
	updateAppealStatus,
} from '@/modules/appeals/appeal.controller';
import { authenticate, authorize } from '@/modules/auth/auth.middleware';
import { publicSubmitRateLimit } from '@/shared/http/rateLimit.middleware';

const router = Router();

// Public routes
router.post('/', publicSubmitRateLimit, createAppeal);

// Protected routes
router.get(
	'/',
	authenticate,
	authorize('appeal:handle'),
	listAppeals
);

router.get(
	'/:id',
	authenticate,
	authorize('appeal:handle'),
	getAppealById
);

router.patch(
	'/:id/status',
	authenticate,
	authorize('appeal:handle'),
	updateAppealStatus
);

export default router;

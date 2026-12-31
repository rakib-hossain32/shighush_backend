import { Router } from 'express';
import {
	getAreaStatistics,
	getStatistics,
} from '@/modules/statistics/statistics.controller';
import { optionalAuth } from '@/modules/auth/auth.middleware';

const router = Router();

// Public: published aggregates only. Authenticated staff may additionally
// request ?scope=all (enforced in the controller).
router.get('/', optionalAuth, getStatistics);
// Public map aggregation: published counts per area, no auth needed.
router.get('/areas', getAreaStatistics);

export default router;

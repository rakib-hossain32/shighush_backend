import { Router } from 'express';
import { getStatistics } from '@/controllers/statistics.controller';
import { optionalAuth } from '@/middlewares/auth.middleware';

const router = Router();

// Public: published aggregates only. Authenticated staff may additionally
// request ?scope=all (enforced in the controller).
router.get('/', optionalAuth, getStatistics);

export default router;

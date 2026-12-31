import { Router } from 'express';
import * as authController from '@/controllers/auth.controller';
import {
	loginRateLimit,
	sensitiveRateLimit,
} from '@/middlewares/rateLimit.middleware';
import { authenticate } from '@/middlewares/auth.middleware';

const router = Router();

router.post('/login', loginRateLimit, authController.login);
router.get('/me', authenticate, authController.me);
router.post('/logout', authenticate, authController.logout);
router.patch(
	'/password',
	authenticate,
	sensitiveRateLimit,
	authController.changePassword,
);

export default router;

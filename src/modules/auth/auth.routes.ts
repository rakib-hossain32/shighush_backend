import { Router } from 'express';
import * as authController from '@/modules/auth/auth.controller';
import {
	loginRateLimit,
	sensitiveRateLimit,
} from '@/shared/http/rateLimit.middleware';
import { authenticate } from '@/modules/auth/auth.middleware';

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

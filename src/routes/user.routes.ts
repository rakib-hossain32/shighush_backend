import { Router } from 'express';
import * as userController from '@/controllers/user.controller';
import { authenticate, authorize } from '@/middlewares/auth.middleware';

const router = Router();

// Staff management is Admin-only. These routes were previously public,
// which allowed anyone to create an Admin account — never remove the
// authenticate/authorize guards.
router.get('/', authenticate, authorize('user:read'), userController.getAllUsers);
router.post(
	'/',
	authenticate,
	authorize('user:write'),
	userController.createUser,
);

export default router;

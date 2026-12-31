import { Router } from 'express';
import {
	getDashboardStats,
	listUsers,
	createUser,
	updateUserRole,
	updateUserActive,
	listAuditLogs,
} from '@/modules/admin/admin.controller';
import { authenticate, authorize } from '@/modules/auth/auth.middleware';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Dashboard stats
router.get('/stats', authorize('stats:read'), getDashboardStats);

// User management (ADMIN only)
router.get('/users', authorize('user:read'), listUsers);
router.post('/users', authorize('user:write'), createUser);
router.patch('/users/:id/role', authorize('user:write'), updateUserRole);
router.patch('/users/:id/active', authorize('user:write'), updateUserActive);

// Audit logs (ADMIN only)
router.get('/audit-logs', authorize('audit:read'), listAuditLogs);

export default router;

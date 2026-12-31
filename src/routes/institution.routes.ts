import { Router } from 'express';
import {
	listInstitutions,
	listInstitutionCandidates,
	listInstitutionMentions,
	getInstitutionBySlug,
	createInstitution,
	updateInstitution,
	deleteInstitution,
} from '@/controllers/institution.controller';
import {
	authenticate,
	authorize,
	optionalAuth,
} from '@/middlewares/auth.middleware';

const router = Router();

// Public routes (candidates/mentions MUST precede /:slug)
router.get('/', optionalAuth, listInstitutions);
router.get('/mentions', listInstitutionMentions);
// Admin only (institution:write is Admin-only in the capability matrix)
router.get(
	'/candidates',
	authenticate,
	authorize('institution:write'),
	listInstitutionCandidates,
);
router.get('/:slug', optionalAuth, getInstitutionBySlug);

// Protected routes (ADMIN only)
router.post('/', authenticate, authorize('institution:write'), createInstitution);
router.patch('/:id', authenticate, authorize('institution:write'), updateInstitution);
router.delete('/:id', authenticate, authorize('institution:write'), deleteInstitution);

export default router;

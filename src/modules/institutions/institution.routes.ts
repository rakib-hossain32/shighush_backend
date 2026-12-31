import { Router } from 'express';
import {
	listInstitutions,
	listInstitutionCandidates,
	linkInstitutionCandidate,
	dismissInstitutionCandidate,
	listInstitutionMentions,
	getInstitutionBySlug,
	createInstitution,
	updateInstitution,
	deleteInstitution,
} from '@/modules/institutions/institution.controller';
import {
	authenticate,
	authorize,
	optionalAuth,
} from '@/modules/auth/auth.middleware';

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
	linkInstitutionCandidate,
	dismissInstitutionCandidate,
);
router.post(
	'/candidates/link',
	authenticate,
	authorize('institution:write'),
	linkInstitutionCandidate,
);
router.post(
	'/candidates/dismiss',
	authenticate,
	authorize('institution:write'),
	dismissInstitutionCandidate,
);
router.get('/:slug', optionalAuth, getInstitutionBySlug);

// Protected routes (ADMIN only)
router.post('/', authenticate, authorize('institution:write'), createInstitution);
router.patch('/:id', authenticate, authorize('institution:write'), updateInstitution);
router.delete('/:id', authenticate, authorize('institution:write'), deleteInstitution);

export default router;

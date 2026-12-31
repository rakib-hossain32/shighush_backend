import { Router } from 'express';
import {
	listPeople,
	listPersonCandidates,
	getPersonBySlug,
	createPerson,
	updatePersonVisibility,
} from '@/modules/people/person.controller';
import {
	authenticate,
	authorize,
	optionalAuth,
} from '@/modules/auth/auth.middleware';

const router = Router();

// Public routes (optionalAuth lets staff see hidden/redacted people)
router.get('/', optionalAuth, listPeople);
// Admin only (person:write); MUST precede /:slug
router.get(
	'/candidates',
	authenticate,
	authorize('person:write'),
	listPersonCandidates,
);
router.get('/:slug', optionalAuth, getPersonBySlug);

// Protected routes (ADMIN only)
router.post('/', authenticate, authorize('person:write'), createPerson);
router.patch(
	'/:id/visibility',
	authenticate,
	authorize('person:write'),
	updatePersonVisibility,
);

export default router;

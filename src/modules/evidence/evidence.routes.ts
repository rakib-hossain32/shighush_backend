import { Router } from 'express';
import {
	uploadEvidence,
	listEvidence,
	downloadEvidence,
	verifyEvidence,
	deleteEvidence,
	authorizeEvidenceAccess,
	requireEvidenceStorage,
} from '@/modules/evidence/evidence.controller';
import {
	authenticate,
	authorize,
	optionalAuth,
} from '@/modules/auth/auth.middleware';
import { upload } from '@/shared/http/upload.middleware';
import { evidenceUploadRateLimit } from '@/shared/http/rateLimit.middleware';

const router = Router();

// Evidence is never public: staff JWT (Admin, or the assigned Moderator)
// or the reporter's secret token in the X-Report-Token header.
// Authorisation runs before multer parses the uploaded file.
router.post(
	'/reports/:reportId/evidence',
	evidenceUploadRateLimit,
	optionalAuth,
	authorizeEvidenceAccess,
	requireEvidenceStorage,
	upload.single('file'),
	uploadEvidence,
);
router.get(
	'/reports/:reportId/evidence',
	optionalAuth,
	authorizeEvidenceAccess,
	listEvidence,
);
router.get('/evidence/:id/download', optionalAuth, downloadEvidence);

// Staff-only moderation actions
router.patch(
	'/evidence/:id/verify',
	authenticate,
	authorize('report:review'),
	verifyEvidence,
);

router.delete(
	'/evidence/:id',
	authenticate,
	authorize('report:remove'),
	deleteEvidence,
);

export default router;

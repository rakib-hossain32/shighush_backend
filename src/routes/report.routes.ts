import { Router } from 'express';
import {
	createReport,
	listReports,
	getReportByCaseId,
	getReportById,
	updateReportStatus,
	assignReport,
	redactReport,
} from '@/controllers/report.controller';
import { trackCase } from '@/controllers/track.controller';
import { authenticate, authorize, optionalAuth } from '@/middlewares/auth.middleware';
import { validate } from '@/middlewares/validate.middleware';
import { createReportSchema } from '@/validation/report.validation';

const router = Router();

// Public / Semi-protected routes
router.post('/', validate(createReportSchema), createReport);
router.get('/', optionalAuth, listReports); // Public gets published; authenticated staff gets queue/all
router.get('/case/:caseId', getReportByCaseId); // By case ID (শি-০০১)
router.get('/track/:caseId', trackCase); // Private tracking — requires secretToken query param
router.get('/:id', optionalAuth, getReportById); // By MongoDB ID

// Protected routes
router.patch(
	'/:id/status',
	authenticate,
	authorize('report:review'),
	updateReportStatus
);

router.post(
	'/:id/assign',
	authenticate,
	authorize('report:review'),
	assignReport
);

router.patch(
	'/:id/redact',
	authenticate,
	authorize('report:redact'),
	redactReport
);

export default router;

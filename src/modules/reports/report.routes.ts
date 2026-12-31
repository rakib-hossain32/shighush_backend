import { Router } from 'express';
import {
	createReport,
	listReports,
	getReportByCaseId,
	getReportById,
	updateReportStatus,
	assignReport,
	redactReport,
	sendModeratorMessage,
} from '@/modules/reports/report.controller';
import { trackCase, replyToCase } from '@/modules/reports/track.controller';
import {
	createInstitutionResponse,
	listInstitutionResponses,
} from '@/modules/institutions/institutionResponse.controller';
import {
	authenticate,
	authorize,
	optionalAuth,
} from '@/modules/auth/auth.middleware';
import { validate } from '@/shared/http/validate.middleware';
import {
	reportSubmitRateLimit,
	trackRateLimit,
} from '@/shared/http/rateLimit.middleware';
import { createReportSchema } from '@/modules/reports/report.validation';

const router = Router();

// Public / Semi-protected routes
router.post('/', reportSubmitRateLimit, validate(createReportSchema), createReport);
router.get('/', optionalAuth, listReports); // Public gets published; authenticated staff gets queue/all
router.get('/case/:caseId', optionalAuth, getReportByCaseId); // By case ID (শি-০০১)
// Private tracking — secret token via X-Report-Token header only.
router.get('/track/:caseId', trackRateLimit, trackCase);
// Reporter reply / additional info (needs_info is not a dead end).
router.post('/track/:caseId/messages', trackRateLimit, replyToCase);
router.get('/:id', optionalAuth, getReportById); // By MongoDB ID

// Protected routes
router.patch(
	'/:id/status',
	authenticate,
	authorize('report:review'),
	updateReportStatus,
);

router.post(
	'/:id/assign',
	authenticate,
	authorize('user:write'),
	assignReport,
);

// Institution right-to-reply: staff record it, public reads published ones.
router.post(
	'/:id/institution-responses',
	authenticate,
	authorize('appeal:handle'),
	createInstitutionResponse,
);
router.get('/:id/institution-responses', optionalAuth, listInstitutionResponses);

// Staff → reporter inbox message without a status change.
router.post(
	'/:id/messages',
	authenticate,
	authorize('report:review'),
	sendModeratorMessage,
);

router.patch(
	'/:id/redact',
	authenticate,
	authorize('report:redact'),
	redactReport,
);

export default router;

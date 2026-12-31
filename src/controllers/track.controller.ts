import { Request, Response, NextFunction } from 'express';
import Report from '@/models/report.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';
import { verifySecretToken } from '@/utils/secretToken';
import { caseIdLookupValues } from '@/utils/caseId';
import { buildTimeline } from '@/utils/timeline';
import InstitutionResponse from '@/models/institutionResponse.model';
import {
	transformInstitutionResponse,
	type InstitutionResponseLike,
} from '@/controllers/institutionResponse.controller';

/**
 * GET /api/v1/reports/track/:caseId
 * Header: X-Report-Token: <secret token issued at submission>
 *
 * Private case tracking. Internal moderator notes are never returned. The token is accepted ONLY via the
 * X-Report-Token header (or a JSON body field) — never as a query
 * parameter, because query strings are written to logs and browser
 * history. Only the token's SHA-256 hash is stored; comparison is
 * timing-safe. The token/hash is never returned.
 */
export const trackCase = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const caseId = String(req.params.caseId ?? '').trim();
		if (!caseId || caseId.length > 40) {
			throw new ApiError(
				Constants.HTTP_STATUS.FORBIDDEN,
				'Case ID অথবা গোপন টোকেন সঠিক নয়।',
				true,
				true,
				'INVALID_REPORT_TOKEN',
			);
		}
		const body = req.body as
			| { token?: unknown; secretToken?: unknown }
			| undefined;
		const token =
			req.get('x-report-token') ||
			(typeof body?.token === 'string' ? body.token : undefined) ||
			(typeof body?.secretToken === 'string' ? body.secretToken : undefined);

		if (!token) {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'গোপন টোকেন প্রয়োজন। X-Report-Token হেডারে টোকেন পাঠান।',
				true,
				true,
				'REPORT_TOKEN_REQUIRED',
			);
		}

		// secretTokenHash has select:false — select it for this query only.
		const report = await Report.findOne({ caseId: { $in: caseIdLookupValues(caseId) } })
			.select('+secretTokenHash')
			.lean();

		// Same error for unknown caseId and wrong token, so case IDs cannot
		// be probed for existence.
		if (!report || !verifySecretToken(token, report.secretTokenHash)) {
			throw new ApiError(
				Constants.HTTP_STATUS.FORBIDDEN,
				'Case ID অথবা গোপন টোকেন সঠিক নয়।',
				true,
				true,
				'INVALID_REPORT_TOKEN',
			);
		}

		// Real events only: statusHistory (or created/published timestamps
		// for pre-Phase-2 reports). No synthetic timeline entries.
		const timeline = buildTimeline(report, 'track');
		const responseRows =
			report.status === 'published'
				? await InstitutionResponse.find({
						reportId: report._id,
						status: 'published',
					})
						.sort({ respondedAt: 1 })
						.lean()
				: [];

		res.json({
			success: true,
			data: {
				caseId: report.caseId,
				status: report.status,
				verificationLevel: report.verificationLevel,
				enableAnonymousInbox: report.enableAnonymousInbox,
				category: report.category,
				area: report.area,
				incidentDate: report.incidentDate?.toISOString(),
				submittedAt: report.createdAt.toISOString(),
				updatedAt: report.updatedAt.toISOString(),
				publishedAt: report.publishedAt?.toISOString() ?? null,
				publicTitle: report.title ?? null,
				timeline,
				responses: responseRows.map((r) =>
					transformInstitutionResponse(r as InstitutionResponseLike),
				),
				// Anonymous inbox messaging is not implemented; empty is the
				// honest state (no fabricated messages).
				messages: [],
			},
		});
	} catch (err) {
		next(err);
	}
};

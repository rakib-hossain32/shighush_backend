import { z } from 'zod';
import Report from '@/modules/reports/report.model';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import { verifySecretToken } from '@/shared/lib/secretToken';
import { caseIdLookupValues } from '@/shared/lib/caseId';
import { buildTimeline, recordStatusEvent } from '@/modules/reports/timeline';
import type { ServiceResult } from '@/shared/lib/serviceContext';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import {
	transformInstitutionResponse,
	type InstitutionResponseLike,
} from '@/modules/institutions/institutionResponse.service';
import {
	APPEALABLE_REPORT_STATUSES,
	REPORTER_MESSAGE_BODY_MAX,
	REPORTER_MESSAGE_MAX,
	canReporterReply,
	isAppealableStatus,
	latestModeratorMessage,
	transformReporterMessages,
} from '@/modules/reports/reporterMessages';
import { detectPii, summarisePii } from '@/shared/lib/piiDetection';

/**
 * Private case tracking + reporter inbox.
 *
 * GET  /api/v1/reports/track/:caseId           (X-Report-Token header)
 * POST /api/v1/reports/track/:caseId/messages  (X-Report-Token header)
 *
 * The token is accepted ONLY via the X-Report-Token header (or a JSON
 * body field) — never as a query parameter, because query strings are
 * written to logs and browser history. Only the token's SHA-256 hash
 * is stored; comparison is timing-safe. The token/hash is never
 * returned. Internal moderator notes (`moderatorNote` /
 * `moderatorNotes`) are NEVER returned here: the reporter only ever
 * sees the explicit reporter-facing `reporterMessages` thread.
 */

function invalidToken(): ApiError {
	// Same error for unknown caseId and wrong token, so case IDs
	// cannot be probed for existence.
	return new ApiError(
		Constants.HTTP_STATUS.FORBIDDEN,
		'Case ID অথবা গোপন টোকেন সঠিক নয়।',
		true,
		true,
		'INVALID_REPORT_TOKEN',
	);
}

async function loadReportForToken(
	caseIdRaw: string,
	token: string | undefined,
) {
	const caseId = caseIdRaw.trim();
	if (!caseId || caseId.length > 40) throw invalidToken();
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
	const report = await Report.findOne({
		caseId: { $in: caseIdLookupValues(caseId) },
	}).select('+secretTokenHash');
	if (!report || !verifySecretToken(token, report.secretTokenHash)) {
		throw invalidToken();
	}
	return report;
}

type TrackReport = Awaited<ReturnType<typeof loadReportForToken>>;

async function trackPayload(report: TrackReport) {
	// Real events only: statusHistory (or created/published timestamps
	// for pre-Phase-2 reports). No synthetic timeline entries.
	const timeline = buildTimeline(report, 'track');
	const appealEligible = isAppealableStatus(report.status);
	const responseRows = appealEligible
		? await InstitutionResponse.find({
				reportId: report._id,
				status: 'published',
			})
				.sort({ respondedAt: 1 })
				.lean()
		: [];
	const messages = transformReporterMessages(report.reporterMessages);
	return {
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
		/** Public slug when the report is publicly visible, else null. */
		publicSlug: appealEligible ? report.caseId : null,
		isPublic: appealEligible,
		timeline,
		responses: responseRows.map((r) =>
			transformInstitutionResponse(r as InstitutionResponseLike),
		),
		/**
		 * Real reporter inbox: every reporter-facing moderator message
		 * (needs_info question, rejection/removal reason, appeal
		 * decision, standalone staff message) and every reporter
		 * reply, oldest first. Internal moderator notes never appear.
		 */
		messages,
		/** Latest moderator → reporter message body, or null. */
		reporterMessage: latestModeratorMessage(report.reporterMessages),
		/**
		 * True when the token holder may add information right now:
		 * the status must allow replies AND (inbox opted in, or staff
		 * explicitly asked via needs_info — the one opt-out exception).
		 */
		canReply:
			canReporterReply(report.status) &&
			(Boolean(report.enableAnonymousInbox) ||
				report.status === 'needs_info'),
		/** True when a public appeal may be filed for this case. */
		appealEligible,
		appeal: {
			eligible: appealEligible,
			caseId: report.caseId,
			allowedStatuses: [...APPEALABLE_REPORT_STATUSES],
		},
	};
}

export async function trackCase(
	caseIdRaw: string,
	token: string | undefined,
): Promise<ServiceResult> {
	const report = await loadReportForToken(caseIdRaw, token);
	return { data: await trackPayload(report) };
}

const reporterReplySchema = z
	.object({
		body: z.string().trim().min(1).max(REPORTER_MESSAGE_BODY_MAX).optional(),
		message: z
			.string()
			.trim()
			.min(1)
			.max(REPORTER_MESSAGE_BODY_MAX)
			.optional(),
		text: z.string().trim().min(1).max(REPORTER_MESSAGE_BODY_MAX).optional(),
		additionalInfo: z
			.string()
			.trim()
			.min(1)
			.max(REPORTER_MESSAGE_BODY_MAX)
			.optional(),
		// Accepted so a client that only has the token in the body works;
		// the header remains the preferred channel.
		token: z.string().max(500).optional(),
		secretToken: z.string().max(500).optional(),
	})
	.strict()
	.refine(
		(v) => Boolean(v.body || v.message || v.text || v.additionalInfo),
		{ message: 'বার্তা লিখুন', path: ['body'] },
	);

/**
 * Reporter adds information / answers a needs_info request.
 * A reply while `needs_info` moves the case back to `under_review`
 * so it re-enters the moderation queue instead of stalling forever.
 * Closed cases (rejected/removed/archived) reject with 409 — the
 * reporter still sees the recorded reason in `messages`.
 */
export async function replyToCase(
	caseIdRaw: string,
	token: string | undefined,
	body: unknown,
): Promise<ServiceResult> {
	const parsed = reporterReplySchema.safeParse(body ?? {});
	if (!parsed.success) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'দেওয়া তথ্য সঠিক নয়।',
			parsed.error.errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			})),
			true,
			'VALIDATION_ERROR',
		);
	}
	const effectiveToken =
		token || parsed.data.token || parsed.data.secretToken;
	const report = await loadReportForToken(caseIdRaw, effectiveToken);

	if (!canReporterReply(report.status)) {
		throw new ApiError(
			409,
			'এই কেসটি শেষ হয়ে গেছে, এখানে আর তথ্য যোগ করা যাবে না। সিদ্ধান্তের কারণ উপরের বার্তায় দেওয়া আছে।',
			true,
			true,
			'REPORT_CLOSED',
		);
	}
	// Opt-out enforcement, mirrored on the staff side: with the inbox
	// off the reporter cannot open a general thread either. Answering
	// an explicit needs_info question remains possible.
	if (!report.enableAnonymousInbox && report.status !== 'needs_info') {
		throw new ApiError(
			403,
			'জমা দেওয়ার সময় গোপন ইনবক্স বন্ধ রাখা হয়েছিল, তাই এখান থেকে বার্তা পাঠানো যাবে না। অবস্থার পরিবর্তন সময়রেখায় দেখা যাবে।',
			true,
			true,
			'INBOX_DISABLED',
		);
	}
	report.reporterMessages = report.reporterMessages ?? [];
	if (report.reporterMessages.length >= REPORTER_MESSAGE_MAX) {
		throw new ApiError(
			409,
			'এই কেসে বার্তার সীমা পূর্ণ হয়ে গেছে।',
			true,
			true,
			'MESSAGE_LIMIT_REACHED',
		);
	}

	const text = (parsed.data.body ||
		parsed.data.message ||
		parsed.data.text ||
		parsed.data.additionalInfo) as string;
	report.reporterMessages.push({
		from: 'reporter',
		body: text,
		kind: 'reporter_reply',
		at: new Date(),
	});
	// Reporter-supplied text may carry personal data; flag it for
	// moderators exactly like submission text. It is never public.
	const findings = summarisePii(detectPii(text));
	report.piiFindings = [
		...new Set([...(report.piiFindings ?? []), ...findings]),
	];

	const fromStatus = report.status;
	if (report.status === 'needs_info') {
		report.status = 'under_review';
		recordStatusEvent(report, 'under_review', {
			note: 'অভিযোগকারী অতিরিক্ত তথ্য দিয়েছেন',
			source: 'reporter_reply',
		});
	}
	await report.save();

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: {
			...(await trackPayload(report)),
			previousStatus: fromStatus,
			message:
				fromStatus === 'needs_info'
					? 'ধন্যবাদ, আপনার তথ্য পৌঁছেছে। কেসটি আবার পর্যালোচনায় গেছে।'
					: 'আপনার বার্তা পৌঁছেছে।',
		},
	};
}

import { Request, Response, NextFunction } from 'express';
import Report from '@/models/report.model';
import { Constants } from '@/config/constants';
import ApiError from '@/utils/ApiError';

/**
 * GET /api/reports/track/:caseId?token=<secretToken>
 *
 * Private case tracking endpoint. Requires the one-time secret token issued
 * at submission time. Never returns the secretToken itself.
 */
export const trackCase = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { caseId } = req.params;
		const { token } = req.query;

		if (!token || typeof token !== 'string') {
			throw new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'Secret Token প্রয়োজন।',
			);
		}

		// secretToken has select:false — must explicitly select it for this query only
		const report = await Report.findOne({ caseId })
			.select('+secretToken')
			.lean();

		if (!report) {
			throw new ApiError(
				Constants.HTTP_STATUS.NOT_FOUND,
				'এই Case ID দিয়ে কোনো নথি পাওয়া যায়নি।',
			);
		}

		// Constant-time comparison to prevent timing attacks
		let tokenValid = false;
		try {
			const tokenBuffer = Buffer.from(token, 'hex');
			const storedBuffer = Buffer.from(report.secretToken ?? '', 'hex');
			if (tokenBuffer.length === storedBuffer.length && tokenBuffer.length > 0) {
				const { timingSafeEqual } = await import('crypto');
				tokenValid = timingSafeEqual(tokenBuffer, storedBuffer);
			}
		} catch {
			tokenValid = false;
		}

		if (!tokenValid) {
			throw new ApiError(
				Constants.HTTP_STATUS.FORBIDDEN,
				'Secret Token সঠিক নয় বা মেয়াদোত্তীর্ণ।',
			);
		}

		// Build status timeline from report history
		const STATUS_LABELS: Record<string, string> = {
			received: 'জমা গৃহীত',
			submitted: 'জমা গৃহীত',
			needs_info: 'অতিরিক্ত তথ্য প্রয়োজন',
			under_review: 'পর্যালোচনা চলছে',
			awaiting_redaction: 'রিডাকশনের জন্য অপেক্ষারত',
			published: 'প্রকাশিত',
			rejected: 'প্রত্যাখ্যাত',
			archived: 'আর্কাইভড',
			removed: 'সরানো হয়েছে',
			resolved: 'সমাধান হয়েছে',
		};

		const timeline = [
			{
				id: 'submitted',
				status: report.status,
				note: STATUS_LABELS[report.status] ?? report.status,
				at: report.createdAt.toISOString(),
			},
		];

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
				moderatorNote: report.moderatorNote ?? null,
				timeline,
				messages: [], // anonymous inbox messages — future feature
			},
		});
	} catch (err) {
		next(err);
	}
};

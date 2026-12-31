import { Request, Response, NextFunction } from 'express';
import * as evidenceService from '@/modules/evidence/evidence.service';
import type { IReport } from '@/modules/reports/report.model';
import type { AuthRequest } from '@/modules/auth/auth.middleware';
import { parsePagination, stringQueryParam } from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/**
 * Thin HTTP layer: parse the request (incl. the reporter's secret token,
 * accepted only via the X-Report-Token header or a JSON body field —
 * never a query parameter), delegate to evidence.service, respond.
 */

type EvidenceRequest = AuthRequest & { evidenceReport?: IReport };

function accessFrom(req: Request): evidenceService.EvidenceAccess {
	const header = req.get('x-report-token');
	const body = req.body as
		{ token?: unknown; secretToken?: unknown } | undefined;
	const reportToken =
		header ||
		(typeof body?.token === 'string' ? body.token : undefined) ||
		(typeof body?.secretToken === 'string' ? body.secretToken : undefined);
	return { ...actorFrom(req), reportToken };
}

/**
 * Route middleware: authorise evidence access for :reportId BEFORE multer
 * parses any uploaded file. Requires optionalAuth to have run first.
 */
export const authorizeEvidenceAccess = async (
	req: Request,
	_res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		(req as EvidenceRequest).evidenceReport =
			await evidenceService.authorizeEvidence(
				String(req.params.reportId ?? ''),
				accessFrom(req),
			);
		next();
	} catch (err) {
		next(err);
	}
};

/** Fail honestly (503) before accepting an upload we cannot store. */
export const requireEvidenceStorage = (
	_req: Request,
	_res: Response,
	next: NextFunction,
): void => {
	try {
		evidenceService.requireEvidenceStorage();
		next();
	} catch (err) {
		next(err);
	}
};

export const uploadEvidence = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await evidenceService.uploadEvidence(
				accessFrom(req),
				String(req.params.reportId ?? ''),
				(req as EvidenceRequest).evidenceReport,
				req.file,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const listEvidence = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await evidenceService.listEvidence(
				String(req.params.reportId ?? ''),
				(req as EvidenceRequest).evidenceReport,
				{
					...parsePagination(req, 50, 100),
					verified: stringQueryParam(req, 'verified', 10),
				},
			),
		);
	} catch (err) {
		next(err);
	}
};

export const downloadEvidence = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const download = await evidenceService.downloadEvidence(
			accessFrom(req),
			String(req.params.id ?? ''),
		);
		if (download.kind === 'redirect') {
			res.redirect(302, download.url);
			return;
		}
		res.setHeader('Content-Type', download.mimeType);
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader(
			'Content-Disposition',
			`attachment; filename="${download.filename}"`,
		);
		res.sendFile(download.filePath);
	} catch (err) {
		next(err);
	}
};

export const verifyEvidence = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await evidenceService.verifyEvidence(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const deleteEvidence = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await evidenceService.deleteEvidence(
				actorFrom(req),
				String(req.params.id ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

import { Request, Response, NextFunction } from 'express';
import * as reportService from '@/modules/reports/report.service';
import type { CreateReportInput } from '@/modules/reports/report.validation';
import {
	parsePagination,
	stringListQueryParam,
	stringQueryParam,
} from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to report.service, respond. */

/** Request carrying data pre-validated by the validate() middleware. */
type ValidatedRequest<T> = Request & { validated: T };

export const createReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.createReport(
				(req as ValidatedRequest<CreateReportInput>).validated,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const listReports = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.listReports(actorFrom(req), {
				...parsePagination(req),
				status: stringListQueryParam(req, 'status'),
				view: stringQueryParam(req, 'view', 20),
				assignment: stringQueryParam(req, 'assignment', 20),
				category: stringListQueryParam(req, 'category'),
				area: stringListQueryParam(req, 'area', {
					maxItems: 50,
					maxLength: 100,
				}),
				verificationLevel: stringListQueryParam(
					req,
					'verificationLevel',
				),
				flaggedOnly:
					req.query.flaggedOnly === '1' ||
					req.query.flaggedOnly === 'true',
				search: stringQueryParam(req, 'search', 120),
				institution:
					stringQueryParam(req, 'institution', 120) ??
					stringQueryParam(req, 'institutionId', 120),
				sort: stringQueryParam(req, 'sort', 20),
			}),
		);
	} catch (err) {
		next(err);
	}
};

/** GET /reports/case/:caseId — optionalAuth gives staff their scoped view. */
export const getReportByCaseId = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.getReportByCaseId(
				actorFrom(req),
				String(req.params.caseId ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

/** GET /reports/:id — id or caseId (slug), same scope rules. */
export const getReportById = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.getReportById(
				actorFrom(req),
				String(req.params.id ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateReportStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.updateReportStatus(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const assignReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.assignReport(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const redactReport = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.redactReport(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

/** Staff → reporter inbox message (no status change). */
export const sendModeratorMessage = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await reportService.sendModeratorMessage(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

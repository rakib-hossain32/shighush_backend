import { Request, Response, NextFunction } from 'express';
import * as institutionResponseService from '@/modules/institutions/institutionResponse.service';
import { parsePagination } from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse, delegate to institutionResponse.service, respond. */

export const createInstitutionResponse = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionResponseService.createInstitutionResponse(
				actorFrom(req),
				String(req.params.reportId ?? req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const listInstitutionResponses = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionResponseService.listInstitutionResponses(
				actorFrom(req),
				String(req.params.reportId ?? req.params.id ?? ''),
				parsePagination(req, 20, 50),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateInstitutionResponse = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionResponseService.updateInstitutionResponse(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

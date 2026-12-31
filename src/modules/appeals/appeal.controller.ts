import { Request, Response, NextFunction } from 'express';
import * as appealService from '@/modules/appeals/appeal.service';
import {
	parsePagination,
	stringListQueryParam,
	stringQueryParam,
} from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to appeal.service, respond. */

export const createAppeal = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await appealService.createAppeal(req.body));
	} catch (err) {
		next(err);
	}
};

export const listAppeals = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await appealService.listAppeals(actorFrom(req), {
				...parsePagination(req),
				status: stringListQueryParam(req, 'status', { maxLength: 30 }),
				reason: stringListQueryParam(req, 'reason', { maxLength: 40 }),
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const getAppealById = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await appealService.getAppealById(
				actorFrom(req),
				String(req.params.id ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateAppealStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await appealService.updateAppealStatus(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

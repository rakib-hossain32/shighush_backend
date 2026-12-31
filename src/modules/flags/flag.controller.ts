import { Request, Response, NextFunction } from 'express';
import * as flagService from '@/modules/flags/flag.service';
import {
	parsePagination,
	stringListQueryParam,
	stringQueryParam,
} from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to flag.service, respond. */

export const createFlag = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await flagService.createFlag(req.body));
	} catch (err) {
		next(err);
	}
};

export const listFlags = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await flagService.listFlags(actorFrom(req), {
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

export const getFlagById = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await flagService.getFlagById(
				actorFrom(req),
				String(req.params.id ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateFlagStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await flagService.updateFlagStatus(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

import { Request, Response, NextFunction } from 'express';
import * as statisticsService from '@/modules/statistics/statistics.service';
import { stringQueryParam } from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to statistics.service, respond. */

export const getStatistics = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await statisticsService.getStatistics(actorFrom(req), {
				scope: stringQueryParam(req, 'scope', 20),
				period: stringQueryParam(req, 'period', 10),
			}),
		);
	} catch (err) {
		next(err);
	}
};

/** Public: published-report counts per area for the map (no 100 cap). */
export const getAreaStatistics = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await statisticsService.getAreaStatistics(
				stringQueryParam(req, 'period', 10),
			),
		);
	} catch (err) {
		next(err);
	}
};

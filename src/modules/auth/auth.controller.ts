import { Request, Response, NextFunction } from 'express';
import * as authService from '@/modules/auth/auth.service';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to auth.service, respond. */

export const login = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await authService.login(req.body, actorFrom(req)));
	} catch (err) {
		next(err);
	}
};

export const me = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await authService.me(actorFrom(req)));
	} catch (err) {
		next(err);
	}
};

export const logout = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await authService.logout(actorFrom(req)));
	} catch (err) {
		next(err);
	}
};

export const changePassword = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await authService.changePassword(actorFrom(req), req.body),
		);
	} catch (err) {
		next(err);
	}
};

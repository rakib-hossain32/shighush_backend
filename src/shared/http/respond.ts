import type { Request, Response } from 'express';
import { Constants } from '@/shared/config/constants';
import type {
	ActorContext,
	AuthUser,
	ServiceResult,
} from '@/shared/lib/serviceContext';

/** Extract the actor context services need from an Express request. */
export function actorFrom(req: Request): ActorContext {
	return {
		user: (req as Request & { user?: AuthUser }).user,
		ipAddress: req.ip,
		userAgent: req.get('user-agent'),
	};
}

/** Send a service result in the standard success envelope. */
export function sendResult<T>(res: Response, result: ServiceResult<T>): void {
	res.status(result.status ?? Constants.HTTP_STATUS.OK).json({
		success: true,
		data: result.data,
		...(result.meta ? { meta: result.meta } : {}),
		...(result.message ? { message: result.message } : {}),
	});
}

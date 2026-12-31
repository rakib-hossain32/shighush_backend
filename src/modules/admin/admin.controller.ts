import { Request, Response, NextFunction } from 'express';
import * as adminService from '@/modules/admin/admin.service';
import { parsePagination, stringQueryParam } from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to admin.service, respond. */

function dateQueryParam(req: Request, name: string): Date | undefined {
	const raw = stringQueryParam(req, name, 40);
	if (!raw) return undefined;
	const date = new Date(raw);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

export const getDashboardStats = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await adminService.getDashboardStats(actorFrom(req)));
	} catch (err) {
		next(err);
	}
};

/** GET /admin/users?page&limit&role&isActive&search (name/email substring). */
export const listUsers = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await adminService.listUsers({
				...parsePagination(req),
				role: stringQueryParam(req, 'role', 20),
				isActive: stringQueryParam(req, 'isActive', 10),
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const createUser = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await adminService.createUser(actorFrom(req), req.body),
		);
	} catch (err) {
		next(err);
	}
};

export const updateUserRole = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await adminService.updateUserRole(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateUserActive = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await adminService.updateUserActive(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

/**
 * GET /admin/audit-logs?page&limit&userId&action&targetType&search&from&to
 * (`search` matches action/targetType/targetId; `from`/`to` are ISO dates
 * bounding createdAt inclusively; invalid dates are ignored).
 */
export const listAuditLogs = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await adminService.listAuditLogs({
				...parsePagination(req, 50),
				userId: stringQueryParam(req, 'userId', 64),
				action: stringQueryParam(req, 'action', 100),
				targetType: stringQueryParam(req, 'targetType', 30),
				search: stringQueryParam(req, 'search', 120),
				from: dateQueryParam(req, 'from'),
				to: dateQueryParam(req, 'to'),
			}),
		);
	} catch (err) {
		next(err);
	}
};

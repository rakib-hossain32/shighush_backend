import { Request, Response, NextFunction } from 'express';
import * as institutionService from '@/modules/institutions/institution.service';
import {
	parsePagination,
	stringListQueryParam,
	stringQueryParam,
} from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to institution.service, respond. */

export const listInstitutions = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionService.listInstitutions(actorFrom(req), {
				...parsePagination(req),
				status: stringQueryParam(req, 'status', 20),
				categories: [
					...stringListQueryParam(req, 'category'),
					...stringListQueryParam(req, 'category[]'),
				],
				areas: [
					...stringListQueryParam(req, 'area'),
					...stringListQueryParam(req, 'area[]'),
				],
				types: stringListQueryParam(req, 'type'),
				search: stringQueryParam(req, 'search', 120),
				group: stringQueryParam(req, 'group', 40),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const getInstitutionBySlug = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionService.getInstitutionBySlug(
				actorFrom(req),
				String(req.params.slug ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const createInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionService.createInstitution(
				actorFrom(req),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const updateInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionService.updateInstitution(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const deleteInstitution = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await institutionService.deleteInstitution(
				actorFrom(req),
				String(req.params.id ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const listInstitutionCandidates = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const { page, limit } = parsePagination(req);
		sendResult(
			res,
			await institutionService.listInstitutionCandidates({
				page,
				limit,
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const listInstitutionMentions = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const { page, limit } = parsePagination(req);
		sendResult(
			res,
			await institutionService.listInstitutionMentions({
				page,
				limit,
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const linkInstitutionCandidate = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await institutionService.linkInstitutionCandidate(actorFrom(req), req.body));
	} catch (err) {
		next(err);
	}
};

export const dismissInstitutionCandidate = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await institutionService.dismissInstitutionCandidate(actorFrom(req), req.body));
	} catch (err) {
		next(err);
	}
};

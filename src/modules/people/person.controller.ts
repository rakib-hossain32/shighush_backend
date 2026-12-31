import { Request, Response, NextFunction } from 'express';
import * as personService from '@/modules/people/person.service';
import { parsePagination, stringQueryParam } from '@/shared/lib/pagination';
import { actorFrom, sendResult } from '@/shared/http/respond';

/** Thin HTTP layer: parse the request, delegate to person.service, respond. */

/** GET /people?page&limit&search&visibility (visibility: Admin only). */
export const listPeople = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await personService.listPeople(actorFrom(req), {
				...parsePagination(req),
				visibility: stringQueryParam(req, 'visibility', 20),
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const getPersonBySlug = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await personService.getPersonBySlug(
				actorFrom(req),
				String(req.params.slug ?? ''),
			),
		);
	} catch (err) {
		next(err);
	}
};

export const createPerson = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await personService.createPerson(actorFrom(req), req.body),
		);
	} catch (err) {
		next(err);
	}
};

export const updatePersonVisibility = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(
			res,
			await personService.updatePersonVisibility(
				actorFrom(req),
				String(req.params.id ?? ''),
				req.body,
			),
		);
	} catch (err) {
		next(err);
	}
};

export const listPersonCandidates = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		const { page, limit } = parsePagination(req);
		sendResult(
			res,
			await personService.listPersonCandidates({
				page,
				limit,
				search: stringQueryParam(req, 'search', 120),
			}),
		);
	} catch (err) {
		next(err);
	}
};

export const linkPersonCandidate = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await personService.linkPersonCandidate(actorFrom(req), req.body));
	} catch (err) {
		next(err);
	}
};

export const dismissPersonCandidate = async (
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> => {
	try {
		sendResult(res, await personService.dismissPersonCandidate(actorFrom(req), req.body));
	} catch (err) {
		next(err);
	}
};

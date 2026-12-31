/** Authenticated staff user attached by the auth middleware. */
export interface AuthUser {
	id: string;
	role: 'Admin' | 'Moderator';
	name?: string;
	email?: string;
}

/**
 * Explicit inputs every feature service receives instead of the Express
 * request. Controllers extract these from `req` (parse step); services
 * never see `req`/`res`, so business logic is testable without HTTP.
 */
export interface ActorContext {
	/** Authenticated staff user, when the route ran auth middleware. */
	user?: AuthUser;
	ipAddress?: string;
	userAgent?: string;
}

/**
 * What a service returns to its controller: the payload plus the HTTP
 * status / pagination meta / message the controller puts in the standard
 * `{ success, data, meta?, message? }` envelope. Errors are thrown as
 * ApiError and handled by the error middleware, exactly as before.
 */
export interface ServiceResult<T = unknown> {
	status?: number;
	data: T;
	meta?: { page: number; limit: number; total: number; totalPages: number };
	message?: string;
}

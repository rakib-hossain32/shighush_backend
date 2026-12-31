export const Constants = {
	HTTP_STATUS: {
		OK: 200,
		CREATED: 201,
		BAD_REQUEST: 400,
		UNAUTHORIZED: 401,
		FORBIDDEN: 403,
		NOT_FOUND: 404,
		CONFLICT: 409,
		INTERNAL_ERROR: 500,
		SERVICE_UNAVAILABLE: 503,
	},
	PAGINATION: {
		DEFAULT_LIMIT: 20,
		MAX_LIMIT: 100,
		MAX_PAGE: 10000,
	},
	/** Staff roles — the only roles that exist in this system. */
	ROLES: {
		ADMIN: 'Admin',
		MODERATOR: 'Moderator',
	},
	EVIDENCE: {
		MAX_PER_REPORT: 20,
	},
} as const;

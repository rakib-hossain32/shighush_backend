declare global {
	namespace NodeJS {
		interface ProcessEnv {
			NODE_ENV?: 'development' | 'production' | 'test';
			PORT?: string;
			HOST?: string;
			CLIENT_URL?: string;
			FRONTEND_URL?: string;
			LOG_LEVEL?: string;
			JWT_SECRET?: string;
			JWT_EXPIRES_IN?: string;
			MONGODB_URI?: string;
			TRUST_PROXY?: string;
			VERCEL?: string;
		}
	}
	namespace Express {
		interface Request {
			/** Correlation id set by the requestId middleware. */
			id?: string;
			/** Authenticated staff user, set by authenticate/optionalAuth. */
			user?: {
				id: string;
				role: 'Admin' | 'Moderator';
				name?: string;
				email?: string;
			};
		}
	}
}

export {};

// NOTE: there are deliberately no `declare module '@/*'` wildcard
// declarations here. Path aliases are resolved by tsconfig `paths`, so
// imports through `@/` are fully type-checked like any other import.

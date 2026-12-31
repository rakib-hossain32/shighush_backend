import dotenv from 'dotenv';
import path from 'path';
import { createRequire } from 'module';

// Load environment variables at the very beginning
dotenv.config({ quiet: true });

// Register tsconfig paths for runtime resolution in dev (tsx). In the
// compiled build, tsc-alias has already rewritten `@/` imports, and in
// production tsconfig-paths (a devDependency) may be absent — both are
// fine, registration is best-effort only.
try {
	const requireModule = createRequire(__filename);
	const tsConfigPaths = requireModule('tsconfig-paths') as {
		register: (options: {
			baseUrl: string;
			paths: Record<string, string[]>;
		}) => void;
	};
	tsConfigPaths.register({
		baseUrl: path.resolve(process.cwd()),
		paths: {
			'@/*': ['src/*', 'dist/*'],
		},
	});
} catch {
	// tsconfig-paths unavailable (production build) — aliases already resolved.
}

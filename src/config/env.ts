import dotenv from 'dotenv';
import path from 'path';

// Load environment variables at the very beginning
dotenv.config();

// Register tsconfig paths for runtime resolution
try {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const tsConfigPaths = require('tsconfig-paths');
	tsConfigPaths.register({
		baseUrl: path.resolve(process.cwd()),
		paths: {
			'@/*': ['src/*', 'dist/*'],
		},
	});
} catch {
	// Fallback if tsconfig-paths is not available
}

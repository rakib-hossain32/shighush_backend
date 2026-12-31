import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
	resolve: {
		alias: {
			'@': path.resolve(process.cwd(), 'src'),
		},
	},
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		// Integration tests share one in-memory MongoDB; run serially.
		fileParallelism: false,
		testTimeout: 30000,
		hookTimeout: 60000,
		env: {
			NODE_ENV: 'test',
			JWT_SECRET: 'test-jwt-secret-at-least-32-characters-long',
			MONGODB_URI: 'mongodb://127.0.0.1:27017/shighush-test-unused',
			CLIENT_URL: 'http://localhost:3000',
			LOG_LEVEL: 'silent',
			RATE_LIMIT_DISABLED: 'true',
		},
	},
});

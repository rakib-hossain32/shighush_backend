import '@/config/env'; // Load env first
import app from './app';
import config from '@/config/environment';
import logger from '@/utils/logger';
import { connectDatabase } from '@/config/database';

// Connect to DB on cold start (for Vercel serverless)
connectDatabase();

// Only start HTTP server when NOT on Vercel (local development)
if (!process.env.VERCEL) {
	const startServer = async (): Promise<void> => {
		try {
			await connectDatabase();

			const server = app.listen(config.port, () => {
				logger.info(
					`Server running in ${config.env} mode at http://${config.host}:${config.port}`,
				);
			});

			const shutdown = async (signal: string): Promise<void> => {
				logger.info(`${signal} received. Shutting down gracefully...`);

				server.close(async () => {
					await connectDatabase();
					logger.info('Server closed.');
					process.exit(0);
				});

				setTimeout(() => {
					logger.error('Forced shutdown after timeout');
					process.exit(1);
				}, 10000);
			};

			process.on('SIGINT', () => shutdown('SIGINT'));
			process.on('SIGTERM', () => shutdown('SIGTERM'));
		} catch (error) {
			logger.error('Failed to start server:', error as any);
			process.exit(1);
		}
	};

	startServer();
}

// Export for Vercel serverless handler
export default app;

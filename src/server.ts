import '@/shared/config/env'; // Load env first
import app from './app';
import config from '@/shared/config/environment';
import logger from '@/shared/lib/logger';
import { connectDatabase, disconnectDatabase } from '@/shared/config/database';

/**
 * Local/long-lived server bootstrap. On Vercel the api/index.ts handler
 * is used instead and this file only re-exports the app.
 *
 * Exactly one initial connection is made here (the cached promise in
 * shared/config/database); request handlers never reconnect a healthy pool.
 * Shutdown closes the HTTP server first, then disconnects MongoDB.
 */
if (!process.env.VERCEL) {
	const startServer = async (): Promise<void> => {
		try {
			await connectDatabase();
		} catch (err) {
			logger.error(
				{ err: err instanceof Error ? err.message : 'unknown error' },
				'Failed to connect to MongoDB; server not started',
			);
			process.exitCode = 1;
			return;
		}

		const server = app.listen(config.port, () => {
			logger.info(
				`Server running in ${config.env} mode at http://${config.host}:${config.port}`,
			);
		});

		let shuttingDown = false;
		const shutdown = (signal: string): void => {
			if (shuttingDown) return;
			shuttingDown = true;
			logger.info(`${signal} received. Shutting down gracefully...`);

			const forceTimer = setTimeout(() => {
				logger.error('Forced shutdown after timeout');
				process.exitCode = 1;
				server.closeAllConnections?.();
			}, 10000);
			forceTimer.unref();

			server.close(() => {
				clearTimeout(forceTimer);
				disconnectDatabase()
					.then(() => {
						logger.info('Server closed and MongoDB disconnected.');
					})
					.catch((err: unknown) => {
						logger.error(
							{ err: err instanceof Error ? err.message : 'unknown error' },
							'MongoDB disconnect failed during shutdown',
						);
						process.exitCode = 1;
					});
			});
		};

		process.on('SIGINT', () => shutdown('SIGINT'));
		process.on('SIGTERM', () => shutdown('SIGTERM'));
	};

	void startServer();
}

// Export for Vercel serverless handler
export default app;

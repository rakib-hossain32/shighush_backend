import mongoose from 'mongoose';
import config from './environment';
import logger from '@/shared/lib/logger';

/**
 * Serverless-safe MongoDB connection.
 *
 * - One cached connection promise per process (kept on globalThis so warm
 *   serverless invocations and module reloads reuse it instead of opening
 *   a new pool per request).
 * - `connectDatabase()` is cheap when already connected: it returns
 *   immediately without touching the network. The per-request middleware
 *   only *checks* readiness; it never reconnects a healthy connection.
 * - Failures throw to the caller. This module never calls process.exit —
 *   the HTTP server bootstrap decides whether a failed first connection
 *   is fatal, and request handlers turn it into a 503.
 * - bufferCommands is off: when the DB is down, queries fail fast with a
 *   clear error instead of silently buffering for ~10s.
 */

interface DatabaseCache {
	promise: Promise<typeof mongoose> | null;
}

const globalCache = globalThis as typeof globalThis & {
	__shighushDb?: DatabaseCache;
};
const cache: DatabaseCache = (globalCache.__shighushDb ??= { promise: null });

mongoose.set('strictQuery', true);
mongoose.set('bufferCommands', false);

mongoose.connection.on('disconnected', () => {
	cache.promise = null;
});
mongoose.connection.on('error', (err: Error) => {
	// Connection errors are also surfaced to the awaiting caller; log here
	// so background drops are visible. Never log the URI/credentials.
	logger.error({ err: { name: err.name, message: err.message } }, 'MongoDB connection error');
});

export type DatabaseState = 'connected' | 'connecting' | 'disconnecting' | 'disconnected';

export function databaseState(): DatabaseState {
	switch (mongoose.connection.readyState) {
		case 1:
			return 'connected';
		case 2:
			return 'connecting';
		case 3:
			return 'disconnecting';
		default:
			return 'disconnected';
	}
}

export function isDatabaseConnected(): boolean {
	return mongoose.connection.readyState === 1;
}

export async function connectDatabase(): Promise<typeof mongoose> {
	if (mongoose.connection.readyState === 1) {
		return mongoose;
	}
	if (cache.promise) {
		return cache.promise;
	}

	cache.promise = mongoose
		.connect(config.mongodbUri, {
			maxPoolSize: config.db.maxPoolSize,
			minPoolSize: config.db.minPoolSize,
			serverSelectionTimeoutMS: config.db.serverSelectionTimeoutMs,
			connectTimeoutMS: config.db.connectTimeoutMs,
			socketTimeoutMS: config.db.socketTimeoutMs,
			bufferCommands: false,
			// Serverless instances must not each try to build indexes on
			// cold start in production; indexes are synced by migration.
			autoIndex: !config.isProduction,
		})
		.then((connected) => {
			logger.info('MongoDB connected successfully');
			return connected;
		})
		.catch((err: unknown) => {
			cache.promise = null;
			logger.error(
				{
					err: {
						name: err instanceof Error ? err.name : 'UnknownError',
						message: err instanceof Error ? err.message : 'connection failed',
					},
				},
				'MongoDB connection failed',
			);
			throw err;
		});
	return cache.promise;
}

/** Graceful shutdown / test teardown. Safe to call when already closed. */
export async function disconnectDatabase(): Promise<void> {
	cache.promise = null;
	if (mongoose.connection.readyState !== 0) {
		await mongoose.disconnect();
	}
}

/**
 * Readiness probe: true only when connected AND the server answers a ping
 * within the timeout. Used by /health/ready — never by liveness.
 */
export async function pingDatabase(timeoutMs = 2000): Promise<boolean> {
	if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
		return false;
	}
	try {
		const ping = mongoose.connection.db.admin().ping();
		const timeout = new Promise<never>((_resolve, reject) => {
			setTimeout(() => reject(new Error('ping timeout')), timeoutMs).unref?.();
		});
		await Promise.race([ping, timeout]);
		return true;
	} catch {
		return false;
	}
}

import mongoose from 'mongoose';
import config from './environment';
import logger from '@/utils/logger';

// Cache the connection promise to avoid multiple connections in serverless
let cachedConnection: Promise<typeof mongoose> | null = null;

export const connectDatabase = async (): Promise<typeof mongoose | null> => {
	// If already connected, return mongoose
	if (mongoose.connection.readyState === 1) {
		return mongoose;
	}

	// If a connection attempt is in progress, wait for it
	if (cachedConnection) {
		try {
			return await cachedConnection;
		} catch {
			cachedConnection = null;
		}
	}

	try {
		mongoose.set('strictQuery', true);
		cachedConnection = mongoose.connect(config.mongodbUri, {
			serverSelectionTimeoutMS: 5000,
		} as mongoose.ConnectOptions);
		await cachedConnection;
		logger.info('MongoDB connected successfully');
		return mongoose;
	} catch (err) {
		cachedConnection = null;
		logger.error(`MongoDB connection failed: ${(err as Error)?.message || String(err)}`);
		// Never kill process in serverless / Vercel environment
		if (!process.env.VERCEL) {
			process.exit(1);
		}
		return null;
	}
};

import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { hashSecretToken } from '@/shared/lib/secretToken';

dotenv.config();

/**
 * One-time migration: reports created before secret-token hashing stored
 * the plaintext token in `secretToken`. Hash each stored plaintext into
 * `secretTokenHash` and remove the plaintext, so reporters' existing
 * tokens keep working while the database no longer holds usable tokens.
 *
 * Usage: pnpm migrate:secret-tokens
 * Safe to re-run: already-migrated reports are skipped.
 */
const migrate = async () => {
	try {
		await mongoose.connect(
			process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/shighush',
		);
		const reports = mongoose.connection.collection('reports');
		const legacy = await reports
			.find(
				{ secretToken: { $exists: true, $type: 'string' } },
				{ projection: { secretToken: 1 } },
			)
			.toArray();
		console.log(`Found ${legacy.length} report(s) with plaintext tokens.`);
		let migrated = 0;
		for (const report of legacy) {
			await reports.updateOne(
				{ _id: report._id },
				{
					$set: {
						secretTokenHash: hashSecretToken(report.secretToken as string),
					},
					$unset: { secretToken: '' },
				},
			);
			migrated += 1;
		}
		console.log(`Migrated ${migrated} report(s). Plaintext tokens removed.`);
		await mongoose.disconnect();
		process.exit(0);
	} catch (error) {
		console.error(
			'Secret-token migration failed:',
			error instanceof Error ? error.message : error,
		);
		process.exit(1);
	}
};

migrate();

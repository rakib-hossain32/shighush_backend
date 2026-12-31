import mongoose from 'mongoose';
import dotenv from 'dotenv';
import User from '@/modules/users/user.model';
import {
	assertSeedEnvironmentAllowed,
	requireSeedAdmin,
} from './seedGuard';

dotenv.config();

/**
 * Bootstrap the first Admin from environment variables:
 *   SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD (strong), SEED_ADMIN_NAME (optional)
 * There is no default credential and the password is never printed.
 * In production, ALLOW_PRODUCTION_SEED=true is also required.
 */
const seedAdmin = async () => {
	try {
		assertSeedEnvironmentAllowed();
		const account = requireSeedAdmin();

		await mongoose.connect(
			process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/shighush',
		);
		console.log('MongoDB connected for admin bootstrap');

		const adminExists = await User.findOne({ role: 'Admin' })
			.select('_id')
			.lean();
		if (adminExists) {
			console.log('An Admin user already exists. Bootstrap skipped.');
			await mongoose.disconnect();
			process.exit(0);
		}

		const emailTaken = await User.findOne({ email: account.email })
			.select('_id')
			.lean();
		if (emailTaken) {
			throw new Error(
				'SEED_ADMIN_EMAIL is already used by an existing account.',
			);
		}

		await User.create({
			name: account.name,
			email: account.email,
			password: account.password,
			role: 'Admin',
		});
		console.log(`Admin user created: ${account.email}`);

		await mongoose.disconnect();
		process.exit(0);
	} catch (error) {
		console.error(
			'Error bootstrapping admin user:',
			error instanceof Error ? error.message : error,
		);
		process.exit(1);
	}
};

seedAdmin();

/**
 * Safety guards shared by the seed/bootstrap scripts.
 *
 * - No default credentials exist anywhere: admin/moderator email+password
 *   must be supplied via environment variables.
 * - Production seeding requires explicit ALLOW_PRODUCTION_SEED=true.
 * - Wiping data requires SEED_CONFIRM_WIPE=DELETE_ALL_DATA.
 * Password values are never printed.
 */

export interface SeedAccount {
	name: string;
	email: string;
	password: string;
}

export function assertSeedEnvironmentAllowed(): void {
	if (
		process.env.NODE_ENV === 'production' &&
		process.env.ALLOW_PRODUCTION_SEED !== 'true'
	) {
		throw new Error(
			'Refusing to run seed in production. ' +
				'Set ALLOW_PRODUCTION_SEED=true only if you really mean to seed the production database.',
		);
	}
}

export function assertWipeConfirmed(): void {
	if (process.env.SEED_CONFIRM_WIPE !== 'DELETE_ALL_DATA') {
		throw new Error(
			'Refusing to wipe existing data. ' +
				'This seed deletes all users, institutions and reports. ' +
				'Set SEED_CONFIRM_WIPE=DELETE_ALL_DATA to confirm.',
		);
	}
}

function isStrongPassword(password: string): boolean {
	return (
		password.length >= 12 &&
		/[a-z]/.test(password) &&
		/[A-Z]/.test(password) &&
		/[0-9]/.test(password) &&
		/[^A-Za-z0-9]/.test(password)
	);
}

/**
 * Read a seed account from SEED_<PREFIX>_EMAIL / _PASSWORD / _NAME.
 * Returns null when neither email nor password is set (account skipped);
 * throws a clear error when only one is set or the password is weak.
 */
export function readSeedAccount(
	prefix: 'ADMIN' | 'MODERATOR',
	defaultName: string,
): SeedAccount | null {
	const email = process.env[`SEED_${prefix}_EMAIL`]?.trim().toLowerCase();
	const password = process.env[`SEED_${prefix}_PASSWORD`];
	const name = process.env[`SEED_${prefix}_NAME`]?.trim() || defaultName;

	if (!email && !password) return null;
	if (!email || !password) {
		throw new Error(
			`SEED_${prefix}_EMAIL and SEED_${prefix}_PASSWORD must both be set (or both omitted).`,
		);
	}
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
		throw new Error(`SEED_${prefix}_EMAIL is not a valid email address.`);
	}
	if (!isStrongPassword(password)) {
		throw new Error(
			`SEED_${prefix}_PASSWORD is too weak: use at least 12 characters with upper/lower case letters, a digit and a symbol.`,
		);
	}
	return { name, email, password };
}

export function requireSeedAdmin(): SeedAccount {
	const admin = readSeedAccount('ADMIN', 'Admin');
	if (!admin) {
		throw new Error(
			'SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD environment variables are required. ' +
				'There is no default admin credential.',
		);
	}
	return admin;
}

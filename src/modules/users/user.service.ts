import User from '@/modules/users/user.model';
import ApiError from '@/shared/errors/ApiError';
import { Constants } from '@/shared/config/constants';
import type { CreateUserInput } from '@/modules/users/user.validation';
import { escapeRegExp } from '@/shared/lib/pagination';

export interface PublicUser {
	id: string;
	name: string;
	email: string;
	role: 'Admin' | 'Moderator';
	isActive: boolean;
	lastLoginAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

function toPublicUser(user: {
	_id: unknown;
	name: string;
	email: string;
	role: 'Admin' | 'Moderator';
	isActive?: boolean;
	lastLoginAt?: Date;
	createdAt: Date;
	updatedAt: Date;
}): PublicUser {
	return {
		id: String(user._id),
		name: user.name,
		email: user.email,
		role: user.role,
		isActive: user.isActive !== false,
		lastLoginAt: user.lastLoginAt ?? null,
		createdAt: user.createdAt,
		updatedAt: user.updatedAt,
	};
}

/** Filters for GET /users (all optional, backwards compatible). */
export interface ListUsersFilters {
	/** Case-insensitive substring match on name or email. */
	search?: string;
	role?: string;
	isActive?: string;
}

export const listUsers = async (
	page: number,
	limit: number,
	filters: ListUsersFilters = {},
): Promise<{ users: PublicUser[]; total: number }> => {
	const query: Record<string, unknown> = {};
	if (filters.role === 'Admin' || filters.role === 'Moderator') {
		query.role = filters.role;
	}
	if (filters.isActive === 'true') query.isActive = { $ne: false };
	if (filters.isActive === 'false') query.isActive = false;
	if (filters.search) {
		const term = escapeRegExp(filters.search);
		query.$or = [
			{ name: { $regex: term, $options: 'i' } },
			{ email: { $regex: term, $options: 'i' } },
		];
	}
	const [users, total] = await Promise.all([
		User.find(query)
			.select('-password')
			.sort({ createdAt: -1 })
			.skip((page - 1) * limit)
			.limit(limit)
			.lean(),
		User.countDocuments(query),
	]);
	return { users: users.map(toPublicUser), total };
};

/**
 * Create a staff user from already-validated, whitelisted input only.
 * Raw request bodies must never reach this function (mass assignment).
 */
export const createUser = async (
	data: CreateUserInput,
): Promise<PublicUser> => {
	const email = data.email.trim().toLowerCase();
	const existing = await User.findOne({ email }).select('_id').lean();
	if (existing) {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			'এই ইমেইল দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট আছে।',
			true,
			true,
			'DUPLICATE_EMAIL',
		);
	}
	const user = await User.create({
		name: data.name,
		email,
		password: data.password,
		role: data.role,
	});
	return toPublicUser(user);
};

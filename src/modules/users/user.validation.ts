import { z } from 'zod';

/** Staff roles — the only values ever accepted from clients. */
export const STAFF_ROLES = ['Admin', 'Moderator'] as const;

/**
 * Strong staff password policy: at least 12 characters with upper/lower
 * case letters, a digit and a symbol.
 */
export const strongPasswordSchema = z
	.string()
	.min(12, 'পাসওয়ার্ড অন্তত ১২ অক্ষরের হতে হবে')
	.max(128, 'পাসওয়ার্ড অনেক বড়')
	.regex(/[a-z]/, 'পাসওয়ার্ডে ছোট হাতের অক্ষর থাকতে হবে')
	.regex(/[A-Z]/, 'পাসওয়ার্ডে বড় হাতের অক্ষর থাকতে হবে')
	.regex(/[0-9]/, 'পাসওয়ার্ডে সংখ্যা থাকতে হবে')
	.regex(/[^A-Za-z0-9]/, 'পাসওয়ার্ডে বিশেষ চিহ্ন থাকতে হবে');

export const createUserSchema = z
	.object({
		name: z.string().trim().min(2, 'নাম অন্তত ২ অক্ষরে লিখুন').max(100),
		email: z
			.string()
			.trim()
			.toLowerCase()
			.email('সঠিক ইমেইল ঠিকানা দিন')
			.max(254),
		password: strongPasswordSchema,
		role: z.enum(STAFF_ROLES, {
			errorMap: () => ({ message: 'ভূমিকা Admin অথবা Moderator হতে হবে' }),
		}),
	})
	.strict();

export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserRoleSchema = z
	.object({
		role: z.enum(STAFF_ROLES, {
			errorMap: () => ({ message: 'ভূমিকা Admin অথবা Moderator হতে হবে' }),
		}),
	})
	.strict();

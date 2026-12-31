import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import logger from '@/shared/lib/logger';
import ApiError from '@/shared/errors/ApiError';

/**
 * Central error handler. NOTE: Express only recognises error-handling
 * middleware by its FOUR parameters — removing `next` silently disables it
 * and errors fall through to Express's default HTML stack-trace page.
 *
 * Every error leaves as the same JSON envelope:
 *   { success: false, message: <Bengali>, error: { code, message, details? } }
 * (`message` is duplicated at top level for existing frontend parsing.)
 * Stack traces and raw internal messages are never sent to the client.
 */

interface NormalisedError {
	status: number;
	code: string;
	message: string;
	details?: unknown;
}

const DEFAULT_CODE_BY_STATUS: Record<number, string> = {
	400: 'BAD_REQUEST',
	401: 'UNAUTHORIZED',
	403: 'FORBIDDEN',
	404: 'NOT_FOUND',
	409: 'CONFLICT',
	413: 'PAYLOAD_TOO_LARGE',
	429: 'RATE_LIMITED',
	500: 'INTERNAL_ERROR',
	503: 'SERVICE_UNAVAILABLE',
};

/** Legacy English messages still thrown in some controllers → Bengali. */
const MESSAGE_TRANSLATIONS: Record<string, string> = {
	'Invalid input': 'দেওয়া তথ্য সঠিক নয়।',
	'Invalid credentials': 'ইমেইল বা পাসওয়ার্ড সঠিক নয়।',
	'Report not found': 'নথি পাওয়া যায়নি।',
	'Appeal not found': 'আপিল পাওয়া যায়নি।',
	'Flag not found': 'ফ্ল্যাগ পাওয়া যায়নি।',
	'Institution not found': 'প্রতিষ্ঠান পাওয়া যায়নি।',
	'Person not found': 'ব্যক্তির তথ্য পাওয়া যায়নি।',
	'User not found': 'ব্যবহারকারী পাওয়া যায়নি।',
	'Evidence not found': 'প্রমাণ পাওয়া যায়নি।',
	'Invalid status': 'অবৈধ অবস্থা।',
	'Invalid role': 'অবৈধ ভূমিকা।',
	'Invalid visibility value': 'অবৈধ দৃশ্যমানতার মান।',
	'User with this email already exists':
		'এই ইমেইল দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট আছে।',
	'Institution with this slug already exists':
		'এই slug দিয়ে ইতিমধ্যে একটি প্রতিষ্ঠান আছে।',
	'Person with this slug already exists':
		'এই slug দিয়ে ইতিমধ্যে একজন ব্যক্তি আছেন।',
	'No file uploaded': 'কোনো ফাইল আপলোড করা হয়নি।',
	'Narrative required': 'বিবরণ প্রয়োজন।',
	'Invalid decision': 'অবৈধ সিদ্ধান্ত।',
	'Invalid status or decision': 'অবৈধ অবস্থা বা সিদ্ধান্ত।',
};

function sanitiseDetails(errors: unknown): unknown {
	if (!Array.isArray(errors)) return undefined;
	const details = errors
		.map((entry) => {
			if (entry && typeof entry === 'object') {
				const record = entry as Record<string, unknown>;
				// Zod issues carry `path` + `message`; our own details carry
				// `field` + `message`/`labels`. Never echo submitted values.
				const field = Array.isArray(record.path)
					? record.path.join('.')
					: typeof record.field === 'string'
						? record.field
						: undefined;
				const message =
					typeof record.message === 'string'
						? record.message
						: undefined;
				const labels = Array.isArray(record.labels)
					? record.labels.filter((l) => typeof l === 'string')
					: undefined;
				if (field || message || labels) {
					return {
						...(field ? { field } : {}),
						...(message ? { message } : {}),
						...(labels ? { labels } : {}),
					};
				}
			}
			return undefined;
		})
		.filter(Boolean);
	return details.length > 0 ? details : undefined;
}

function normalise(err: unknown): NormalisedError {
	if (err instanceof ApiError) {
		const status = err.statusCode || 500;
		if (status >= 500 && !err.isOperational) {
			return {
				status,
				code: err.code || 'INTERNAL_ERROR',
				message: 'সার্ভারে সমস্যা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
			};
		}
		return {
			status,
			code: err.code || DEFAULT_CODE_BY_STATUS[status] || 'ERROR',
			message: MESSAGE_TRANSLATIONS[err.message] || err.message,
			details: sanitiseDetails(err.errors),
		};
	}

	if (err instanceof ZodError) {
		return {
			status: 400,
			code: 'VALIDATION_ERROR',
			message: 'দেওয়া তথ্য সঠিক নয়।',
			details: sanitiseDetails(err.errors),
		};
	}

	const record = (err ?? {}) as Record<string, unknown>;
	const name = typeof record.name === 'string' ? record.name : '';

	// Multer upload errors
	if (name === 'MulterError') {
		const tooLarge = record.code === 'LIMIT_FILE_SIZE';
		return {
			status: tooLarge ? 413 : 400,
			code: tooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR',
			message: tooLarge
				? 'ফাইলটি অনেক বড়। সর্বোচ্চ ১০ MB পর্যন্ত আপলোড করা যাবে।'
				: 'ফাইল আপলোড করা যায়নি।',
		};
	}

	// JWT errors
	if (name === 'JsonWebTokenError' || name === 'TokenExpiredError') {
		return {
			status: 401,
			code: name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
			message:
				name === 'TokenExpiredError'
					? 'সেশনের মেয়াদ শেষ হয়েছে। আবার লগইন করুন।'
					: 'লগইন তথ্য সঠিক নয়। আবার লগইন করুন।',
		};
	}

	// Optimistic-concurrency conflict (two staff decided at once)
	if (name === 'VersionError') {
		return {
			status: 409,
			code: 'CONFLICT',
			message: 'অন্য কেউ নথিটি হালনাগাদ করেছেন। পৃষ্ঠা রিফ্রেশ করুন।',
		};
	}

	// Mongoose duplicate key
	if (record.code === 11000) {
		return {
			status: 409,
			code: 'DUPLICATE',
			message: 'একই তথ্য ইতিমধ্যে রয়েছে।',
		};
	}

	// Mongoose validation / cast errors
	if (name === 'ValidationError') {
		return {
			status: 400,
			code: 'VALIDATION_ERROR',
			message: 'দেওয়া তথ্য সঠিক নয়।',
		};
	}
	if (name === 'CastError') {
		return {
			status: 400,
			code: 'INVALID_ID',
			message: 'দেওয়া আইডিটি সঠিক নয়।',
		};
	}

	// Database unavailable (server selection / buffering timeout)
	if (
		name === 'MongoServerSelectionError' ||
		name === 'MongooseError' ||
		name === 'MongoNetworkError'
	) {
		return {
			status: 503,
			code: 'DATABASE_UNAVAILABLE',
			message: 'সেবাটি সাময়িকভাবে অনুপলব্ধ। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
		};
	}

	// Malformed JSON body (body-parser)
	if (err instanceof SyntaxError && 'body' in record) {
		return {
			status: 400,
			code: 'INVALID_JSON',
			message: 'পাঠানো তথ্য পড়া যায়নি।',
		};
	}

	// Payload too large (body-parser)
	if (record.type === 'entity.too.large' || record.status === 413) {
		return {
			status: 413,
			code: 'PAYLOAD_TOO_LARGE',
			message: 'পাঠানো তথ্য অনেক বড়।',
		};
	}

	return {
		status: 500,
		code: 'INTERNAL_ERROR',
		message: 'সার্ভারে সমস্যা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
	};
}

const errorHandler = (
	err: unknown,
	req: Request,
	res: Response,
	_next: NextFunction,
): void => {
	const { status, code, message, details } = normalise(err);

	if (status >= 500) {
		logger.error(
			{ err, code, requestId: req.id },
			`[${status}] ${err instanceof Error ? err.message : 'Unknown error'}`,
		);
	} else {
		logger.warn({ requestId: req.id }, `[${status}] ${code}: ${message}`);
	}

	if (res.headersSent) return;
	res.status(status).json({
		success: false,
		message,
		error: {
			code,
			message,
			...(details ? { details } : {}),
		},
		...(req.id ? { requestId: req.id } : {}),
	});
};

export default errorHandler;

import type { Request } from 'express';
import { Constants } from '@/shared/config/constants';

/**
 * Query-parameter hardening shared by every list endpoint.
 *
 * Rules:
 * - Only plain strings (or arrays of plain strings) are accepted. Object
 *   values such as `?status[$ne]=x` are ignored, never passed to Mongo.
 * - Pagination is always bounded: 1 <= page <= MAX_PAGE and
 *   1 <= limit <= maxLimit, so no caller can pull a whole collection or
 *   force a huge skip.
 * - List filters are whitelisted by the caller against known enums.
 */

function parseBoundedInt(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof value !== 'string') return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

export function parsePagination(
	req: Request,
	defaultLimit: number = Constants.PAGINATION.DEFAULT_LIMIT,
	maxLimit: number = Constants.PAGINATION.MAX_LIMIT,
): { page: number; limit: number; skip: number } {
	const page = parseBoundedInt(req.query.page, 1, 1, Constants.PAGINATION.MAX_PAGE);
	const limit = parseBoundedInt(req.query.limit, defaultLimit, 1, maxLimit);
	return { page, limit, skip: (page - 1) * limit };
}

export function paginationMeta(
	page: number,
	limit: number,
	total: number,
): { page: number; limit: number; total: number; totalPages: number } {
	return { page, limit, total, totalPages: Math.ceil(total / limit) };
}

/** Only accept plain string query values (rejects ?x[$ne]= object injection). */
export function stringQueryParam(
	req: Request,
	name: string,
	maxLength = 200,
): string | undefined {
	const value = req.query[name];
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim().slice(0, maxLength);
	return trimmed || undefined;
}

/**
 * Accept `?x=a,b` or `?x=a&x=b` list values. Non-string entries are
 * dropped, each value is length-capped, and the list itself is capped.
 * Callers must still whitelist the returned values against known enums.
 */
export function stringListQueryParam(
	req: Request,
	name: string,
	options: { maxItems?: number; maxLength?: number } = {},
): string[] {
	const maxItems = options.maxItems ?? 20;
	const maxLength = options.maxLength ?? 100;
	const raw = req.query[name];
	const values: string[] = [];
	const push = (value: string): void => {
		for (const part of value.split(',')) {
			const trimmed = part.trim().slice(0, maxLength);
			if (trimmed && values.length < maxItems) values.push(trimmed);
		}
	};
	if (typeof raw === 'string') {
		push(raw);
	} else if (Array.isArray(raw)) {
		for (const entry of raw) {
			if (typeof entry === 'string') push(entry);
			if (values.length >= maxItems) break;
		}
	}
	return [...new Set(values)];
}

/** Escape a user-supplied search term before using it in $regex. */
export function escapeRegExp(term: string): string {
	return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

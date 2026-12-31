/**
 * Canonical appeal/flag enums — the ONE set both backend and frontend use.
 * Frontend Phase 2 must use exactly these values (see README "Canonical enums").
 *
 * Legacy values from the pre-Phase-2 backend are accepted on input and
 * normalised to canonical before storage; they are never stored or returned.
 */

export const APPEAL_REASONS = [
	'incorrect_info',
	'privacy_risk',
	'institution_response',
	'other',
] as const;
export type AppealReason = (typeof APPEAL_REASONS)[number];

export const APPEAL_STATUSES = [
	'received',
	'in_review',
	'upheld',
	'rejected',
] as const;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

export const FLAG_REASONS = [
	'privacy_leak',
	'misinformation',
	'threat',
	'harassment',
	'copyright',
	'other',
] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];

export const FLAG_STATUSES = [
	'open',
	'reviewed',
	'actioned',
	'dismissed',
] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];

/** Optional explicit effect a staff decision has on the report itself. */
export const REPORT_ACTIONS = ['remove', 'redact_review', 'none'] as const;
export type ReportAction = (typeof REPORT_ACTIONS)[number];

const APPEAL_REASON_ALIASES: Record<string, AppealReason> = {
	privacy_violation: 'privacy_risk',
	institutional_response: 'institution_response',
};

const APPEAL_STATUS_ALIASES: Record<string, AppealStatus> = {
	resolved: 'upheld',
};

const FLAG_REASON_ALIASES: Record<string, FlagReason> = {
	pii_present: 'privacy_leak',
	false_info: 'misinformation',
	spam: 'other',
	duplicate: 'other',
	inappropriate: 'other',
};

function normalise<T extends string>(
	value: unknown,
	canonical: readonly T[],
	aliases: Record<string, T>,
): T | undefined {
	if (typeof value !== 'string') return undefined;
	if ((canonical as readonly string[]).includes(value)) return value as T;
	return aliases[value];
}

export const normaliseAppealReason = (v: unknown) =>
	normalise(v, APPEAL_REASONS, APPEAL_REASON_ALIASES);
export const normaliseAppealStatus = (v: unknown) =>
	normalise(v, APPEAL_STATUSES, APPEAL_STATUS_ALIASES);
export const normaliseFlagReason = (v: unknown) =>
	normalise(v, FLAG_REASONS, FLAG_REASON_ALIASES);
export const normaliseFlagStatus = (v: unknown) =>
	normalise(v, FLAG_STATUSES, {});

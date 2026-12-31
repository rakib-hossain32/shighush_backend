/**
 * Canonical audit-action vocabulary.
 *
 * Stored actions use colon slugs (`report:moderate:publish`,
 * `appeal:status_change`). The admin UI historically sent dotted
 * slugs (`report.publish`, `appeal.decision`) and filtered by exact
 * match, so nearly every filter returned zero. This module is the
 * single translation table both ways:
 *
 *  - `storedActionsForFilter(input)` accepts a stored colon slug, the
 *    dotted display slug, or a legacy UI alias, and returns the
 *    stored slug(s) to match.
 *  - `displayAction(stored)` returns the dotted slug the UI labels.
 *    The raw stored slug is also returned by the API as `rawAction`.
 */

const DISPLAY_BY_STORED: Record<string, string> = {
	'report:moderate:publish': 'report.publish',
	'report:moderate:request_info': 'report.request_info',
	'report:moderate:await_redaction': 'report.await_redaction',
	'report:moderate:under_review': 'report.under_review',
	'report:moderate:reject': 'report.reject',
	'report:moderate:remove': 'report.remove',
	'report:moderate:archive': 'report.archive',
	'report:moderate:resolve': 'report.resolve',
	'report:status_change': 'report.status_change',
	'report:assign': 'report.assign',
	'report:redact': 'report.redact',
	'report:message': 'report.message',
	'user:create': 'user.create',
	'user:role_change': 'user.role_change',
	'user:activate': 'user.activate',
	'user:deactivate': 'user.deactivate',
	'user:password_change': 'user.password_change',
	'institution:create': 'institution.create',
	'institution:update': 'institution.update',
	'institution:delete': 'institution.delete',
	'institution_response:create': 'institution_response.create',
	'institution_response:update': 'institution_response.update',
	'person:create': 'person.create',
	'person:visibility_change': 'person.visibility_change',
	'evidence:upload': 'evidence.upload',
	'evidence:verify': 'evidence.verify',
	'evidence:delete': 'evidence.delete',
	'appeal:status_change': 'appeal.decision',
	'flag:status_change': 'flag.decision',
	'auth:login': 'auth.login',
	'auth:login_failed': 'auth.login_failed',
	'auth:logout': 'auth.logout',
	'institution:candidate_link': 'institution.candidate_link',
	'institution:candidate_dismiss': 'institution.candidate_dismiss',
	'person:candidate_link': 'person.candidate_link',
	'person:candidate_dismiss': 'person.candidate_dismiss',
};

/** Legacy / alternate UI slugs → stored slug(s). */
const FILTER_ALIASES: Record<string, string[]> = {
	'appeal.status_change': ['appeal:status_change'],
	'flag.status_change': ['flag:status_change'],
	'person.publish_name': ['person:visibility_change'],
	'institution.response': [
		'institution_response:create',
		'institution_response:update',
	],
	'institution_response': [
		'institution_response:create',
		'institution_response:update',
	],
};

const STORED_BY_DISPLAY: Record<string, string[]> = {};
for (const [stored, display] of Object.entries(DISPLAY_BY_STORED)) {
	STORED_BY_DISPLAY[display] = [...(STORED_BY_DISPLAY[display] ?? []), stored];
}

export function displayAction(stored: string): string {
	return DISPLAY_BY_STORED[stored] ?? stored.replace(/:/g, '.');
}

/**
 * Resolve a filter value (any vocabulary) to stored slug(s).
 * Returns null for empty input; an unknown slug resolves to its
 * colon-converted form so the filter honestly matches nothing
 * instead of being silently ignored.
 */
export function storedActionsForFilter(
	input: string | undefined,
): string[] | null {
	const value = input?.trim();
	if (!value) return null;
	if (DISPLAY_BY_STORED[value]) return [value];
	if (FILTER_ALIASES[value]) return FILTER_ALIASES[value];
	if (STORED_BY_DISPLAY[value]) return STORED_BY_DISPLAY[value];
	// report.moderate.publish → report:moderate:publish, etc.
	return [value.replace(/\./g, ':')];
}

/** Every display slug, for UI filter options / documentation. */
export const AUDIT_DISPLAY_ACTIONS = Object.values(DISPLAY_BY_STORED);

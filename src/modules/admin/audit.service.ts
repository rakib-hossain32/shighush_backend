import AuditLog from '@/modules/admin/auditLog.model';
import logger from '@/shared/lib/logger';

/**
 * Write an audit entry without failing the already-completed mutation.
 *
 * Audit writes happen after the business mutation (there is no
 * multi-document transaction on a standalone MongoDB). Returning a 500
 * after the change succeeded would mislead the client into retrying a
 * completed action, so failures are logged loudly instead. Sensitive
 * values (passwords, tokens, raw narratives) must never be put in
 * `details` by callers.
 */
export async function writeAuditLog(entry: {
	userId: string;
	action: string;
	targetType:
		| 'report'
		| 'user'
		| 'institution'
		| 'appeal'
		| 'flag'
		| 'person'
		| 'evidence'
		| 'institution_response';
	targetId: string;
	details?: Record<string, unknown>;
	ipAddress?: string;
	userAgent?: string;
}): Promise<void> {
	try {
		await AuditLog.create({
			...entry,
			userAgent: entry.userAgent?.slice(0, 500),
		});
	} catch (err) {
		logger.error(
			{ err, action: entry.action, targetId: entry.targetId },
			'audit log write failed',
		);
	}
}

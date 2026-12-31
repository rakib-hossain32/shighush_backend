import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Reporter secret (tracking) tokens.
 *
 * The plaintext token is shown to the reporter exactly once at submission.
 * Only its SHA-256 hash is stored in the database, so a database leak does
 * not hand out usable tracking tokens. Comparison is timing-safe.
 *
 * Migration note: reports created before this change stored the plaintext
 * token in `secretToken`. Those values must be migrated once (hash each
 * stored plaintext into `secretTokenHash`, then unset `secretToken`) —
 * hashing the stored plaintext keeps reporters' existing tokens working.
 * Until migrated, old reports cannot be tracked/evidence-accessed with
 * their token. See README "Secret token migration".
 */

export function generateSecretToken(): string {
	return randomBytes(32).toString('hex');
}

export function hashSecretToken(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifySecretToken(
	candidate: string | undefined | null,
	storedHash: string | undefined | null,
): boolean {
	if (!candidate || !storedHash) return false;
	const candidateHash = Buffer.from(hashSecretToken(candidate), 'hex');
	let storedBuffer: Buffer;
	try {
		storedBuffer = Buffer.from(storedHash, 'hex');
	} catch {
		return false;
	}
	if (candidateHash.length !== storedBuffer.length) return false;
	return timingSafeEqual(candidateHash, storedBuffer);
}

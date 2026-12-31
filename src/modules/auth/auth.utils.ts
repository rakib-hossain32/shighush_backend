import jwt, { type SignOptions } from 'jsonwebtoken';
import { Types } from 'mongoose';
import config from '@/shared/config/environment';

export interface TokenPayload {
	id: string | Types.ObjectId;
	role: 'Admin' | 'Moderator';
	/** Token version at issue time; must match the user's current version. */
	tv: number;
}

/**
 * JWT signing/verification use the single validated secret from config
 * (see shared/config/environment.ts). There is no fallback secret: if JWT_SECRET
 * is missing or too short the process refuses to start.
 *
 * The role inside the token is informational only — the auth middleware
 * re-reads the user from the database on every request, so role changes,
 * deactivation and deletion take effect immediately, and bumping
 * tokenVersion (logout/password/role change) revokes issued tokens.
 */
export const generateToken = (payload: TokenPayload): string => {
	return jwt.sign(
		{ id: String(payload.id), role: payload.role, tv: payload.tv },
		config.jwtSecret,
		{
			algorithm: 'HS256',
			expiresIn: config.jwtExpiresIn as SignOptions['expiresIn'],
		},
	);
};

export const verifyToken = (token: string): TokenPayload => {
	const decoded = jwt.verify(token, config.jwtSecret, {
		algorithms: ['HS256'],
	}) as { id?: unknown; role?: unknown; tv?: unknown };
	if (
		typeof decoded.id !== 'string' ||
		(decoded.role !== 'Admin' && decoded.role !== 'Moderator')
	) {
		throw new jwt.JsonWebTokenError('Invalid token payload');
	}
	// Tokens issued before tokenVersion existed carry no tv; they are
	// treated as version 0 and stop working as soon as the user's
	// version is bumped (first logout/password/role change).
	const tv =
		typeof decoded.tv === 'number' && Number.isInteger(decoded.tv) && decoded.tv >= 0
			? decoded.tv
			: 0;
	return { id: decoded.id, role: decoded.role, tv };
};

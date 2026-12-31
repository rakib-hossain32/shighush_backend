import { Types } from 'mongoose';
import User from '@/modules/users/user.model';
import Counter from '@/modules/reports/counter.model';
import logger from '@/shared/lib/logger';

export interface AssignedModeratorResult {
	id: Types.ObjectId;
	name: string;
}

/**
 * Fair round-robin moderator assignment, race-safe.
 *
 * The rotation slot is claimed with an atomic Counter $inc, so two
 * reports submitted at the same moment always receive different slots
 * (the old read-then-set version could hand both to one moderator).
 * Only active Moderators participate; ordering is deterministic
 * (createdAt, then _id). If the moderator list changes size, the modulo
 * keeps distribution even without any stored "last moderator" state.
 */
export async function getNextRoundRobinModerator(): Promise<AssignedModeratorResult | null> {
	try {
		const moderators = await User.find({
			role: 'Moderator',
			isActive: { $ne: false },
		})
			.sort({ createdAt: 1, _id: 1 })
			.select('_id name')
			.limit(200)
			.lean();

		if (moderators.length === 0) {
			return null;
		}

		const counter = await Counter.findOneAndUpdate(
			{ key: 'moderator_round_robin' },
			{ $inc: { seq: 1 } },
			{ upsert: true, new: true },
		);
		const index = (counter.seq - 1) % moderators.length;
		const chosen = moderators[index];

		// Observability only; the atomic seq above is the source of truth.
		await Counter.updateOne(
			{ key: 'moderator_round_robin' },
			{ $set: { lastModeratorId: chosen._id } },
		).catch(() => undefined);

		return {
			id: chosen._id as Types.ObjectId,
			name: chosen.name,
		};
	} catch (error) {
		logger.error({ err: error }, 'Error in getNextRoundRobinModerator');
		return null;
	}
}

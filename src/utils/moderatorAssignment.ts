import { Types } from 'mongoose';
import User from '@/models/user.model';
import Report from '@/models/report.model';
import Counter from '@/models/counter.model';
import logger from '@/utils/logger';

export interface AssignedModeratorResult {
	id: Types.ObjectId;
	name: string;
}

/**
 * Dynamically assigns the next moderator using a fair Round-Robin distribution.
 *
 * Rotation behavior:
 * - Deterministic ordering by user creation timestamp and ID (`createdAt: 1, _id: 1`).
 * - Tracks the last assigned moderator ID in the Counter collection.
 * - If 3 moderators exist: M1 -> M2 -> M3 -> M1 -> M2 -> M3...
 * - If 1 or more moderators are newly added (e.g. after M3, list becomes [M1, M2, M3, M4, M5]):
 *   next assignment smoothly targets the new moderators (M4 -> M5) before cycling back to M1.
 * - If a moderator is removed or their role is changed:
 *   gracefully resets/continues with the next available active moderator without failure.
 */
export async function getNextRoundRobinModerator(): Promise<AssignedModeratorResult | null> {
	try {
		const moderators = await User.find({ role: 'Moderator' })
			.sort({ createdAt: 1, _id: 1 })
			.select('_id name')
			.lean();

		if (!moderators || moderators.length === 0) {
			return null;
		}

		if (moderators.length === 1) {
			const single = moderators[0];
			await Counter.findOneAndUpdate(
				{ key: 'moderator_round_robin' },
				{
					$set: {
						seq: 0,
						lastModeratorId: single._id,
					},
				},
				{ upsert: true, new: true }
			);
			return {
				id: single._id as Types.ObjectId,
				name: single.name,
			};
		}

		// Retrieve previous assignment state from Counter
		const counterDoc = await Counter.findOne({ key: 'moderator_round_robin' });
		let lastAssignedModId: string | null = null;

		if (counterDoc && counterDoc.lastModeratorId) {
			lastAssignedModId = counterDoc.lastModeratorId.toString();
		} else {
			// Fallback: check most recently assigned report in the database
			const lastAssignedReport = await Report.findOne({ assignedTo: { $exists: true, $ne: null } })
				.sort({ createdAt: -1, _id: -1 })
				.select('assignedTo')
				.lean();
			if (lastAssignedReport?.assignedTo) {
				lastAssignedModId = lastAssignedReport.assignedTo.toString();
			}
		}

		let nextIndex = 0;
		if (lastAssignedModId) {
			const lastIndex = moderators.findIndex((m) => m._id.toString() === lastAssignedModId);
			if (lastIndex !== -1) {
				nextIndex = (lastIndex + 1) % moderators.length;
			} else {
				// If previous moderator is no longer an active moderator, restart at beginning
				nextIndex = 0;
			}
		}

		const chosenModerator = moderators[nextIndex];

		// Persist state atomically
		await Counter.findOneAndUpdate(
			{ key: 'moderator_round_robin' },
			{
				$set: {
					seq: nextIndex,
					lastModeratorId: chosenModerator._id,
				},
			},
			{ upsert: true, new: true }
		);

		return {
			id: chosenModerator._id as Types.ObjectId,
			name: chosenModerator.name,
		};
	} catch (error) {
		logger.error({ err: error }, 'Error in getNextRoundRobinModerator');
		return null;
	}
}

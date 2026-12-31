import { Schema, model, Document } from 'mongoose';

/**
 * Singleton DB mutex serialising "remove an active Admin" transitions
 * (demote / deactivate). The last-active-Admin invariant spans two
 * user documents, so a count-then-update on the target alone races:
 * two Admins demoting/deactivating each other both see "2 admins"
 * and both succeed, leaving zero. Holding this lock across the
 * re-read + count + update makes the guard atomic across processes
 * without requiring a replica-set transaction. The lock carries an
 * expiry so a crashed holder cannot wedge staff management forever.
 */
export interface IAdminGuard extends Document {
	key: string;
	lockOwner?: string;
	lockedUntil?: Date;
}

const adminGuardSchema = new Schema<IAdminGuard>(
	{
		key: { type: String, required: true, unique: true, maxlength: 100 },
		lockOwner: { type: String, maxlength: 100 },
		lockedUntil: { type: Date },
	},
	{ timestamps: true },
);

const AdminGuard = model<IAdminGuard>('AdminGuard', adminGuardSchema);
export default AdminGuard;

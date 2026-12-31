import { Schema, model, Document } from 'mongoose';
import bcrypt from 'bcryptjs';

export interface IUser extends Document {
	name: string;
	email: string;
	password?: string; // Optional because select: false might omit it
	role: 'Admin' | 'Moderator';
	/** Inactive staff cannot log in and existing tokens stop working. */
	isActive: boolean;
	/**
	 * Bumped on logout, password change, role change and deactivation.
	 * Tokens carry the version they were issued with; a mismatch means
	 * the token has been revoked even if it has not expired yet.
	 */
	tokenVersion: number;
	lastLoginAt?: Date;
	createdAt: Date;
	updatedAt: Date;
	comparePassword(candidatePassword: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>(
	{
		name: { type: String, required: true, trim: true, maxlength: 100 },
		email: {
			type: String,
			required: true,
			unique: true,
			trim: true,
			lowercase: true,
			maxlength: 254,
			match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
		},
		password: {
			type: String,
			required: true,
			select: false,
			minlength: 8,
			maxlength: 200,
		},
		role: { type: String, enum: ['Admin', 'Moderator'], required: true },
		isActive: { type: Boolean, default: true, index: true },
		tokenVersion: { type: Number, default: 0, min: 0, select: false },
		lastLoginAt: { type: Date },
	},
	{ timestamps: true },
);

userSchema.index({ role: 1, isActive: 1, createdAt: 1 });

// Pre-save hook to hash password before saving
userSchema.pre('save', async function (next) {
	if (!this.isModified('password')) return next();
	try {
		const salt = await bcrypt.genSalt(10);
		this.password = await bcrypt.hash(this.password as string, salt);
		next();
	} catch (err) {
		next(err as Error);
	}
});

// Method to compare password for login
userSchema.methods.comparePassword = async function (
	candidatePassword: string,
): Promise<boolean> {
	if (!this.password) return false;
	return bcrypt.compare(candidatePassword, this.password);
};

const User = model<IUser>('User', userSchema);
export default User;

import { Schema, model, Document, Types } from 'mongoose';

export interface IPerson extends Document {
	slug: string;
	name: string;
	designation?: string;
	institutionId?: Types.ObjectId;
	institutionSlug?: string;
	publicNote?: string;
	/**
	 * Canonical disclosure states:
	 * - hidden: never public (Admin only)
	 * - published: name public after moderator approval
	 *   (frontend vocabulary: approved)
	 * - official_record: name public on the basis of an official record
	 *   (frontend vocabulary: official_record) — PUBLIC, like published
	 * - redacted: legacy value, Admin-only / fail-closed. It used to be
	 *   the (inverted) storage target of official_record, which hid the
	 *   person instead of publishing; such rows stay non-public until an
	 *   Admin explicitly re-chooses a state.
	 */
	nameVisibility: 'hidden' | 'published' | 'official_record' | 'redacted';
	/**
	 * Server-recorded publish attestation: who approved making the name
	 * public, when, and on what counts. Set only by the visibility
	 * endpoint after its threshold check — never at create time.
	 */
	visibilityApprovedBy?: Types.ObjectId;
	visibilityApprovedAt?: Date;
	visibilityAttestationNote?: string;
	/** Set when the name was auto-hidden for dropping below threshold. */
	visibilityAutoHiddenAt?: Date;
	visibilityAutoHideReason?: string;
	reportCount: number;
	verifiedCount: number;
	createdAt: Date;
	updatedAt: Date;
}

const personSchema = new Schema<IPerson>(
	{
		slug: { type: String, required: true, unique: true, maxlength: 100, match: /^[a-z0-9-]+$/ },
		name: { type: String, required: true, trim: true, maxlength: 120 },
		designation: { type: String, trim: true, maxlength: 120 },
		institutionId: { type: Schema.Types.ObjectId, ref: 'Institution' },
		institutionSlug: { type: String, trim: true, maxlength: 100 },
		publicNote: { type: String, trim: true, maxlength: 1000 },
		nameVisibility: {
			type: String,
			enum: ['hidden', 'published', 'official_record', 'redacted'],
			default: 'hidden'
		},
		visibilityApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		visibilityApprovedAt: { type: Date },
		visibilityAttestationNote: { type: String, trim: true, maxlength: 1000 },
		visibilityAutoHiddenAt: { type: Date },
		visibilityAutoHideReason: { type: String, trim: true, maxlength: 500 },
		reportCount: { type: Number, default: 0, min: 0 },
		verifiedCount: { type: Number, default: 0, min: 0 },
	},
	{ timestamps: true }
);

// slug index is already created by unique: true, no need to duplicate
personSchema.index({ nameVisibility: 1, reportCount: -1 });
personSchema.index({ name: 1 });

const Person = model<IPerson>('Person', personSchema);
export default Person;

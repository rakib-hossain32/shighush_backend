import { Schema, model, Document, Types } from 'mongoose';

/**
 * A candidate name an Admin reviewed and dismissed as junk / not a real
 * registry entry (typo, generic text, spam). Persisted so the queue can
 * actually be worked to zero instead of the same name reappearing on
 * every load. Keyed by normalised name + normalised extra (area for
 * institutions, designation for people) — the candidate grouping key.
 * Dismissal never touches the underlying reports.
 */
export interface ICandidateDismissal extends Document {
	kind: 'institution' | 'person';
	normalisedName: string;
	normalisedExtra: string;
	name: string;
	extra?: string;
	reason?: string;
	dismissedBy: Types.ObjectId;
	createdAt: Date;
	updatedAt: Date;
}

const candidateDismissalSchema = new Schema<ICandidateDismissal>(
	{
		kind: { type: String, enum: ['institution', 'person'], required: true },
		normalisedName: { type: String, required: true, maxlength: 200 },
		normalisedExtra: { type: String, required: true, default: '', maxlength: 200 },
		name: { type: String, required: true, maxlength: 200 },
		extra: { type: String, maxlength: 200 },
		reason: { type: String, maxlength: 500 },
		dismissedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
	},
	{ timestamps: true },
);

candidateDismissalSchema.index(
	{ kind: 1, normalisedName: 1, normalisedExtra: 1 },
	{ unique: true },
);

const CandidateDismissal = model<ICandidateDismissal>(
	'CandidateDismissal',
	candidateDismissalSchema,
);
export default CandidateDismissal;

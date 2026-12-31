import { Schema, model, Document, Types } from 'mongoose';

/**
 * Institution right-to-reply (§16.7). A staff member records the response
 * received from the institution; `verified` means staff confirmed the
 * responder's authority to speak for the institution. Contact details are
 * private (select:false) and never appear in public responses.
 */
export interface IInstitutionResponse extends Document {
	reportId: Types.ObjectId;
	institutionId?: Types.ObjectId;
	body: string;
	responderName?: string;
	contactEmail?: string;
	verified: boolean;
	status: 'published' | 'hidden';
	createdBy: Types.ObjectId;
	respondedAt: Date;
	createdAt: Date;
	updatedAt: Date;
}

const schema = new Schema<IInstitutionResponse>(
	{
		reportId: { type: Schema.Types.ObjectId, ref: 'Report', required: true },
		institutionId: { type: Schema.Types.ObjectId, ref: 'Institution' },
		body: { type: String, required: true, trim: true, maxlength: 5000 },
		responderName: { type: String, trim: true, maxlength: 200 },
		contactEmail: {
			type: String,
			trim: true,
			lowercase: true,
			maxlength: 254,
			match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
			select: false,
		},
		verified: { type: Boolean, default: false },
		status: { type: String, enum: ['published', 'hidden'], default: 'published' },
		createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
		respondedAt: { type: Date, default: Date.now },
	},
	{ timestamps: true },
);

schema.index({ reportId: 1, status: 1, respondedAt: 1 });
schema.index({ institutionId: 1, status: 1 });

const InstitutionResponse = model<IInstitutionResponse>(
	'InstitutionResponse',
	schema,
);
export default InstitutionResponse;

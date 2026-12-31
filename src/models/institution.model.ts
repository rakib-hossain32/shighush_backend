import { Schema, model, Document } from 'mongoose';

export interface IInstitution extends Document {
	slug: string;
	nameBn: string;
	nameEn?: string;
	category: string;
	type: string;
	area: string;
	address?: string;
	description?: string;
	officeLevel?: string;
	website?: string;
	status: 'active' | 'archived';
	reportCount: number;
	verifiedReportCount: number;
	createdAt: Date;
	updatedAt: Date;
}

const institutionSchema = new Schema<IInstitution>(
	{
		slug: { type: String, required: true, unique: true, maxlength: 100, match: /^[a-z0-9-]+$/ },
		nameBn: { type: String, required: true, trim: true, maxlength: 200 },
		nameEn: { type: String, trim: true, maxlength: 200 },
		category: { type: String, required: true, trim: true, maxlength: 100 },
		type: { type: String, required: true, trim: true, maxlength: 100 },
		area: { type: String, required: true, trim: true, maxlength: 100 },
		address: { type: String, trim: true, maxlength: 500 },
		description: { type: String, trim: true, maxlength: 2000 },
		officeLevel: { type: String, trim: true, maxlength: 50 },
		website: { type: String, trim: true, maxlength: 500 },
		status: {
			type: String,
			enum: ['active', 'archived'],
			default: 'active',
			index: true,
		},
		reportCount: { type: Number, default: 0, min: 0 },
		verifiedReportCount: { type: Number, default: 0, min: 0 },
	},
	{ timestamps: true }
);

// slug index is already created by unique: true, no need to duplicate
institutionSchema.index({ area: 1, category: 1 });
institutionSchema.index({ nameBn: 1 });
institutionSchema.index({ reportCount: -1 });

const Institution = model<IInstitution>('Institution', institutionSchema);
export default Institution;

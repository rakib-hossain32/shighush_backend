import { Schema, model, Document, Types } from 'mongoose';

export interface IReport extends Document {
	caseId: string;
	title?: string;
	summary?: string;
	institutionName: string;
	institutionNameUnknown: boolean;
	institutionId?: Types.ObjectId;
	category: 'bribery' | 'extortion' | 'service_denial' | 'harassment' | 'abuse_of_power' | 'procurement_irregularity' | 'fraud' | 'other';
	area: string;
	officeName?: string;
	incidentDate: Date;
	incidentDatePrecision: 'exact' | 'month' | 'year' | 'unknown' | 'approximate' | 'month_only' | 'year_only';
	narrative: string;
	rawNarrative?: string;
	moneyAmount?: number;
	moneyType?: 'requested' | 'paid' | 'unknown';
	officialFee?: number;
	accusedName?: string;
	accusedDesignation?: string;
	serviceName?: string;
	referenceNumber?: string;
	enableAnonymousInbox: boolean;
	/**
	 * One-time secret issued at submission time. Never returned after initial response.
	 * The reporter uses this together with caseId to access the private tracking portal.
	 */
	secretToken: string;
	status: 'received' | 'submitted' | 'needs_info' | 'under_review' | 'awaiting_redaction' | 'published' | 'rejected' | 'archived' | 'removed' | 'resolved';
	verificationLevel: 'unverified' | 'evidence_attached' | 'corroborated' | 'official_record';
	publishedAt?: Date;
	reviewedBy?: Types.ObjectId;
	assignedTo?: Types.ObjectId;
	moderatorNote?: string;
	moderatorNotes?: Array<{
		author: Types.ObjectId;
		body: string;
		at: Date;
	}>;
	redactionNotes?: string;
	piiFindings: string[];
	createdAt: Date;
	updatedAt: Date;
}

const reportSchema = new Schema<IReport>(
	{
		caseId: { type: String, required: true, unique: true },
		title: { type: String, trim: true, maxlength: 200 },
		summary: { type: String },
		institutionName: { type: String, required: true, trim: true, maxlength: 200 },
		institutionNameUnknown: { type: Boolean, default: false },
		institutionId: { type: Schema.Types.ObjectId, ref: 'Institution' },
		category: { 
			type: String, 
			enum: ['bribery', 'extortion', 'service_denial', 'harassment', 'abuse_of_power', 'procurement_irregularity', 'fraud', 'other'], 
			required: true 
		},
		area: { type: String, required: true },
		officeName: { type: String },
		incidentDate: { type: Date, required: true },
		incidentDatePrecision: { 
			type: String, 
			enum: ['exact', 'month', 'year', 'unknown', 'approximate', 'month_only', 'year_only'], 
			default: 'exact' 
		},
		narrative: { type: String, required: true },
		rawNarrative: { type: String, select: false },
		moneyAmount: { type: Number },
		moneyType: { type: String, enum: ['requested', 'paid', 'unknown'], default: 'unknown' },
		officialFee: { type: Number },
		accusedName: { type: String },
		accusedDesignation: { type: String },
		serviceName: { type: String },
		referenceNumber: { type: String },
		enableAnonymousInbox: { type: Boolean, default: false },
		secretToken: { type: String, required: true, select: false },
		status: { 
			type: String, 
			enum: ['received', 'submitted', 'needs_info', 'under_review', 'awaiting_redaction', 'published', 'rejected', 'archived', 'removed', 'resolved'], 
			default: 'submitted' 
		},
		verificationLevel: { 
			type: String, 
			enum: ['unverified', 'evidence_attached', 'corroborated', 'official_record'], 
			default: 'unverified' 
		},
		publishedAt: { type: Date },
		reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
		moderatorNote: { type: String },
		moderatorNotes: [
			{
				author: { type: Schema.Types.ObjectId, ref: 'User' },
				body: { type: String },
				at: { type: Date, default: Date.now },
			},
		],
		redactionNotes: { type: String },
		piiFindings: { type: [String], default: [] },
	},
	{ timestamps: true, optimisticConcurrency: true }
);

// Index for efficient queries
reportSchema.index({ status: 1, createdAt: -1 });
// caseId index is already created by unique: true, no need to duplicate
reportSchema.index({ publishedAt: -1 });
reportSchema.index({ area: 1, status: 1 });
// Compound index for private case tracking: caseId + secretToken lookup
reportSchema.index({ caseId: 1, secretToken: 1 });

const Report = model<IReport>('Report', reportSchema);
export default Report;

import { Schema, model, Document, Types } from 'mongoose';

export type ReportStatus =
	| 'received'
	| 'submitted'
	| 'needs_info'
	| 'under_review'
	| 'awaiting_redaction'
	| 'published'
	| 'rejected'
	| 'archived'
	| 'removed'
	| 'resolved';

export type VerificationLevel =
	| 'unverified'
	| 'evidence_attached'
	| 'corroborated'
	| 'official_record';

export interface IReportConsent {
	truthAcknowledged: boolean;
	policyAcknowledged: boolean;
	policyVersion?: string;
	acknowledgedAt: Date;
}

export interface IReport extends Document {
	caseId: string;
	title?: string;
	summary?: string;
	institutionName: string;
	institutionNameUnknown: boolean;
	institutionId?: Types.ObjectId;
	category:
		| 'bribery'
		| 'extortion'
		| 'service_denial'
		| 'harassment'
		| 'abuse_of_power'
		| 'procurement_irregularity'
		| 'fraud'
		| 'other';
	area: string;
	officeName?: string;
	incidentDate: Date;
	incidentDatePrecision:
		| 'exact'
		| 'month'
		| 'year'
		| 'unknown'
		| 'approximate'
		| 'month_only'
		| 'year_only';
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
	 * Reporter consent record, captured at submission. The backend rejects
	 * submissions without both acknowledgements; this is the stored proof.
	 * Staff-internal only — never included in public responses.
	 */
	consent?: IReportConsent;
	/**
	 * SHA-256 hash of the one-time secret issued at submission time.
	 * The plaintext token is returned exactly once and never stored.
	 */
	secretTokenHash: string;
	status: ReportStatus;
	verificationLevel: VerificationLevel;
	publishedAt?: Date;
	reviewedBy?: Types.ObjectId;
	assignedTo?: Types.ObjectId;
	moderatorNote?: string;
	moderatorNotes?: Array<{
		author: Types.ObjectId;
		body: string;
		at: Date;
	}>;
	/**
	 * Reporter-facing inbox thread (moderator ↔ reporter), delivered
	 * only via the secret-token track endpoint or to scoped staff.
	 * Distinct from the internal moderatorNotes above, which must
	 * never reach the reporter. `author` is staff-internal and is
	 * never serialised to the reporter.
	 */
	reporterMessages?: Array<{
		from: 'moderator' | 'reporter';
		body: string;
		kind:
			| 'status_decision'
			| 'needs_info'
			| 'moderator_message'
			| 'reporter_reply'
			| 'appeal_decision';
		author?: Types.ObjectId;
		at: Date;
	}>;
	redactionNotes?: string;
	piiFindings: string[];
	/** Real status-change events; the public/track timeline is built from this. */
	statusHistory: Array<{
		status: string;
		note?: string;
		source?: string;
		actorId?: Types.ObjectId;
		at: Date;
	}>;
	createdAt: Date;
	updatedAt: Date;
}

const MAX_MONEY_BDT = 100_000_000;

const reportSchema = new Schema<IReport>(
	{
		caseId: { type: String, required: true, unique: true, maxlength: 40 },
		title: { type: String, trim: true, maxlength: 200 },
		summary: { type: String, trim: true, maxlength: 1000 },
		institutionName: {
			type: String,
			required: true,
			trim: true,
			maxlength: 200,
		},
		institutionNameUnknown: { type: Boolean, default: false },
		institutionId: { type: Schema.Types.ObjectId, ref: 'Institution' },
		category: {
			type: String,
			enum: [
				'bribery',
				'extortion',
				'service_denial',
				'harassment',
				'abuse_of_power',
				'procurement_irregularity',
				'fraud',
				'other',
			],
			required: true,
		},
		area: { type: String, required: true, trim: true, maxlength: 100 },
		officeName: { type: String, trim: true, maxlength: 200 },
		incidentDate: { type: Date, required: true },
		incidentDatePrecision: {
			type: String,
			enum: [
				'exact',
				'month',
				'year',
				'unknown',
				'approximate',
				'month_only',
				'year_only',
			],
			default: 'exact',
		},
		narrative: { type: String, required: true, maxlength: 20000 },
		rawNarrative: { type: String, select: false, maxlength: 20000 },
		moneyAmount: { type: Number, min: 0, max: MAX_MONEY_BDT },
		moneyType: {
			type: String,
			enum: ['requested', 'paid', 'unknown'],
			default: 'unknown',
		},
		officialFee: { type: Number, min: 0, max: MAX_MONEY_BDT },
		accusedName: { type: String, trim: true, maxlength: 120 },
		accusedDesignation: { type: String, trim: true, maxlength: 120 },
		serviceName: { type: String, trim: true, maxlength: 200 },
		referenceNumber: { type: String, trim: true, maxlength: 80 },
		enableAnonymousInbox: { type: Boolean, default: false },
		consent: {
			truthAcknowledged: { type: Boolean, default: false },
			policyAcknowledged: { type: Boolean, default: false },
			policyVersion: { type: String, trim: true, maxlength: 20 },
			acknowledgedAt: { type: Date },
		},
		secretTokenHash: {
			type: String,
			required: true,
			select: false,
			maxlength: 128,
		},
		status: {
			type: String,
			enum: [
				'received',
				'submitted',
				'needs_info',
				'under_review',
				'awaiting_redaction',
				'published',
				'rejected',
				'archived',
				'removed',
				'resolved',
			],
			default: 'received',
		},
		verificationLevel: {
			type: String,
			enum: [
				'unverified',
				'evidence_attached',
				'corroborated',
				'official_record',
			],
			default: 'unverified',
		},
		publishedAt: { type: Date },
		reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
		moderatorNote: { type: String, maxlength: 2000 },
		moderatorNotes: [
			{
				author: { type: Schema.Types.ObjectId, ref: 'User' },
				body: { type: String, maxlength: 2000 },
				at: { type: Date, default: Date.now },
			},
		],
		reporterMessages: [
			{
				from: {
					type: String,
					enum: ['moderator', 'reporter'],
					required: true,
				},
				body: { type: String, required: true, maxlength: 3000 },
				kind: {
					type: String,
					enum: [
						'status_decision',
						'needs_info',
						'moderator_message',
						'reporter_reply',
						'appeal_decision',
					],
					default: 'moderator_message',
				},
				author: { type: Schema.Types.ObjectId, ref: 'User' },
				at: { type: Date, default: Date.now },
			},
		],
		redactionNotes: { type: String, maxlength: 2000 },
		piiFindings: { type: [String], default: [] },
		statusHistory: [
			{
				status: { type: String, required: true, maxlength: 40 },
				note: { type: String, maxlength: 500 },
				source: { type: String, maxlength: 50 },
				actorId: { type: Schema.Types.ObjectId, ref: 'User' },
				at: { type: Date, default: Date.now },
			},
		],
	},
	{ timestamps: true, optimisticConcurrency: true },
);

// Queue / moderation scope queries
reportSchema.index({ status: 1, createdAt: -1 });
reportSchema.index({ assignedTo: 1, status: 1, createdAt: -1 });
reportSchema.index({ category: 1, status: 1 });
reportSchema.index({ verificationLevel: 1, status: 1 });
// Public surface
reportSchema.index({ publishedAt: -1 });
reportSchema.index({ area: 1, status: 1 });
reportSchema.index({ institutionId: 1, status: 1, publishedAt: -1 });
reportSchema.index({ institutionName: 1, status: 1 });
reportSchema.index({ accusedName: 1, status: 1 });
// caseId is already unique; tracking compares the token hash in code.

const Report = model<IReport>('Report', reportSchema);
export default Report;

import { Schema, model, Document, Types } from 'mongoose';
import {
	FLAG_REASONS,
	FLAG_STATUSES,
	type FlagReason,
	type FlagStatus,
	type ReportAction,
} from '@/shared/domain/enums';

export interface IFlag extends Document {
	reportId: Types.ObjectId;
	caseId?: string;
	reason: FlagReason;
	details?: string;
	/** Private contact for follow-up; staff-only surface. */
	contactEmail?: string;
	status: FlagStatus;
	reportAction?: ReportAction;
	reviewedBy?: Types.ObjectId;
	reviewNotes?: string;
	createdAt: Date;
	updatedAt: Date;
}

const flagSchema = new Schema<IFlag>(
	{
		reportId: { type: Schema.Types.ObjectId, ref: 'Report', required: true },
		caseId: { type: String, maxlength: 40 },
		reason: { type: String, enum: [...FLAG_REASONS], required: true },
		details: { type: String, maxlength: 1000 },
		contactEmail: {
			type: String,
			trim: true,
			lowercase: true,
			maxlength: 254,
			match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
		},
		status: { type: String, enum: [...FLAG_STATUSES], default: 'open' },
		reportAction: { type: String, enum: ['remove', 'redact_review', 'none'] },
		reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		reviewNotes: { type: String, maxlength: 2000 },
	},
	{ timestamps: true, optimisticConcurrency: true },
);

flagSchema.index({ reportId: 1, createdAt: -1 });
flagSchema.index({ caseId: 1 });
flagSchema.index({ status: 1, createdAt: -1 });
// At most one open flag per report+reason (DB-level duplicate guard).
flagSchema.index(
	{ reportId: 1, reason: 1, status: 1 },
	{
		unique: true,
		partialFilterExpression: { status: 'open' },
		name: 'one_open_flag_per_report_reason',
	},
);

const Flag = model<IFlag>('Flag', flagSchema);
export default Flag;

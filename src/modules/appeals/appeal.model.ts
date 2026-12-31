import { Schema, model, Document, Types } from 'mongoose';
import {
	APPEAL_REASONS,
	APPEAL_STATUSES,
	type AppealReason,
	type AppealStatus,
	type ReportAction,
} from '@/shared/domain/enums';

export interface IAppeal extends Document {
	reportId: Types.ObjectId;
	caseId: string;
	reason: AppealReason;
	description: string;
	/** Private contact for the decision notification; staff-only surface. */
	contactEmail?: string;
	status: AppealStatus;
	resolution?: string;
	reportAction?: ReportAction;
	resolvedBy?: Types.ObjectId;
	resolvedAt?: Date;
	createdAt: Date;
	updatedAt: Date;
}

const appealSchema = new Schema<IAppeal>(
	{
		reportId: { type: Schema.Types.ObjectId, ref: 'Report', required: true },
		caseId: { type: String, required: true, maxlength: 40 },
		reason: { type: String, enum: [...APPEAL_REASONS], required: true },
		description: { type: String, required: true, maxlength: 3000 },
		contactEmail: {
			type: String,
			trim: true,
			lowercase: true,
			maxlength: 254,
			match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
		},
		status: { type: String, enum: [...APPEAL_STATUSES], default: 'received' },
		resolution: { type: String, maxlength: 2000 },
		reportAction: { type: String, enum: ['remove', 'redact_review', 'none'] },
		resolvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		resolvedAt: { type: Date },
	},
	{ timestamps: true, optimisticConcurrency: true },
);

appealSchema.index({ reportId: 1, createdAt: -1 });
appealSchema.index({ status: 1, createdAt: -1 });
appealSchema.index({ caseId: 1 });
// At most ONE active appeal per report (DB-level duplicate guard).
// The key is reportId alone: keying on {reportId, status} would allow
// one 'received' AND one 'in_review' appeal at the same time.
// NOTE: existing deployments must drop the old index first
// (pnpm migrate:phase3 does this) before this index can be created.
appealSchema.index(
	{ reportId: 1 },
	{
		unique: true,
		partialFilterExpression: { status: { $in: ['received', 'in_review'] } },
		name: 'one_active_appeal_per_report_v2',
	},
);

const Appeal = model<IAppeal>('Appeal', appealSchema);
export default Appeal;

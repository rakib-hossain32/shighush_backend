import { Schema, model, Document, Types } from 'mongoose';

export interface IEvidence extends Document {
	reportId: Types.ObjectId;
	type: 'document' | 'image' | 'audio' | 'video';
	/**
	 * Controlled download path (`/api/v1/evidence/:id/download`), never a
	 * public/direct storage URL. Access is authorised per request.
	 */
	url: string;
	filename: string;
	originalFilename: string;
	fileSize: number;
	mimeType: string;
	storageProvider: 'local' | 'cloudinary';
	/** Local: filename in uploads/evidence. Cloudinary: public_id. */
	storageKey?: string;
	verified: boolean;
	/** private (default) or redacted_public (moderator-approved public copy). */
	visibility: 'private' | 'redacted_public';
	/**
	 * Redacted public derivative (metadata-stripped copy), created when a
	 * moderator marks the evidence redacted_public. The public download
	 * serves ONLY this file — never the original. Absent = no public copy
	 * exists and the public endpoint must refuse.
	 */
	redactedStorageProvider?: 'local' | 'cloudinary';
	redactedStorageKey?: string;
	redactedFilename?: string;
	redactedMimeType?: string;
	redactedFileSize?: number;
	redactedAt?: Date;
	verifiedBy?: Types.ObjectId;
	verifiedAt?: Date;
	createdAt: Date;
	updatedAt: Date;
}

const evidenceSchema = new Schema<IEvidence>(
	{
		reportId: { type: Schema.Types.ObjectId, ref: 'Report', required: true },
		type: {
			type: String,
			enum: ['document', 'image', 'audio', 'video'],
			required: true,
		},
		url: { type: String, required: true, maxlength: 500 },
		filename: { type: String, required: true, maxlength: 255 },
		originalFilename: { type: String, required: true, maxlength: 255 },
		fileSize: { type: Number, required: true, min: 0, max: 10 * 1024 * 1024 },
		mimeType: { type: String, required: true, maxlength: 120 },
		storageProvider: {
			type: String,
			enum: ['local', 'cloudinary'],
			default: 'local',
		},
		storageKey: { type: String, maxlength: 500 },
		verified: { type: Boolean, default: false },
		visibility: {
			type: String,
			enum: ['private', 'redacted_public'],
			default: 'private',
		},
		redactedStorageProvider: {
			type: String,
			enum: ['local', 'cloudinary'],
		},
		redactedStorageKey: { type: String, maxlength: 500 },
		redactedFilename: { type: String, maxlength: 255 },
		redactedMimeType: { type: String, maxlength: 120 },
		redactedFileSize: { type: Number, min: 0, max: 10 * 1024 * 1024 },
		redactedAt: { type: Date },
		verifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		verifiedAt: { type: Date },
	},
	{ timestamps: true },
);

evidenceSchema.index({ reportId: 1, createdAt: -1 });
evidenceSchema.index({ reportId: 1, verified: 1 });

const Evidence = model<IEvidence>('Evidence', evidenceSchema);
export default Evidence;

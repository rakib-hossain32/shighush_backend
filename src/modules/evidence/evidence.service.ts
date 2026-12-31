import { promises as fs } from 'fs';
import path from 'path';
import { Types } from 'mongoose';
import { z } from 'zod';
import Evidence, { IEvidence } from '@/modules/evidence/evidence.model';
import Report, { IReport } from '@/modules/reports/report.model';
import { writeAuditLog } from '@/modules/admin/audit.service';
import { paginationMeta } from '@/shared/lib/pagination';
import { Constants } from '@/shared/config/constants';
import ApiError from '@/shared/errors/ApiError';
import type { ActorContext, ServiceResult } from '@/shared/lib/serviceContext';
import { detectFileType } from '@/shared/lib/fileType';
import { verifySecretToken } from '@/shared/lib/secretToken';
import {
	assertEvidenceStorageConfigured,
	cloudinarySignedDownloadUrl,
	deleteEvidenceFile,
	localEvidencePath,
	storeEvidenceFile,
} from '@/modules/evidence/evidenceStorage.service';

/**
 * Evidence access model:
 * - Staff: valid JWT. Admins may access any report's evidence; Moderators
 *   evidence of reports assigned to them or unassigned.
 * - Reporter: the report's secret token in the `X-Report-Token` header
 *   (never a query parameter — those end up in logs/history).
 * There is no public evidence upload/list/download.
 */

/** Staff actor plus the reporter's secret token, when supplied. */
export interface EvidenceAccess extends ActorContext {
	reportToken?: string;
}

/** The uploaded file, as parsed by multer in the controller layer. */
export interface UploadedEvidenceFile {
	buffer: Buffer;
	mimetype: string;
	originalname: string;
	size: number;
}

async function loadReport(reportId: string): Promise<IReport> {
	if (!Types.ObjectId.isValid(reportId)) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'নথি পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const report = await Report.findById(reportId).select('+secretTokenHash');
	if (!report) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'নথি পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	return report;
}

function assertEvidenceAccess(access: EvidenceAccess, report: IReport): void {
	if (access.user) {
		if (
			access.user.role === 'Admin' ||
			report.assignedTo?.toString() === access.user.id ||
			!report.assignedTo
		) {
			return;
		}
		throw new ApiError(
			Constants.HTTP_STATUS.FORBIDDEN,
			'শুধু দায়িত্বপ্রাপ্ত মডারেটর এই নথির প্রমাণ দেখতে পারবেন।',
			true,
			true,
			'FORBIDDEN',
		);
	}
	if (verifySecretToken(access.reportToken, report.secretTokenHash)) {
		return;
	}
	throw new ApiError(
		Constants.HTTP_STATUS.UNAUTHORIZED,
		'প্রমাণ দেখতে লগইন করুন অথবা X-Report-Token হেডারে গোপন টোকেন দিন।',
		true,
		true,
		'AUTH_REQUIRED',
	);
}

/** Authorise evidence access for a report; returns the loaded report. */
export async function authorizeEvidence(
	reportId: string,
	access: EvidenceAccess,
): Promise<IReport> {
	const report = await loadReport(reportId);
	assertEvidenceAccess(access, report);
	return report;
}

/** Fail honestly (503) before accepting an upload we cannot store. */
export function requireEvidenceStorage(): void {
	assertEvidenceStorageConfigured();
}

function downloadPath(evidenceId: string): string {
	return `/api/evidence/${evidenceId}/download`;
}

function serializeEvidence(evidence: IEvidence) {
	const id = evidence._id.toString();
	return {
		id,
		reportId: evidence.reportId.toString(),
		type: evidence.type,
		originalFilename: evidence.originalFilename,
		fileSize: evidence.fileSize,
		mimeType: evidence.mimeType,
		verified: evidence.verified,
		visibility: evidence.visibility ?? 'private',
		verifiedBy: evidence.verifiedBy ? evidence.verifiedBy.toString() : null,
		verifiedAt: evidence.verifiedAt ?? null,
		createdAt: evidence.createdAt,
		downloadPath: downloadPath(id),
		// Controlled path only — never a direct/public storage URL.
		url: downloadPath(id),
	};
}

function sanitiseOriginalFilename(name: string): string {
	const base = path.basename(name || 'evidence');
	// Strip control characters and path separators.
	const cleaned = [...base]
		.map((char) => {
			const code = char.codePointAt(0) ?? 0;
			return code < 32 || code === 127 || char === '/' || char === '\\'
				? '_'
				: char;
		})
		.join('');
	return cleaned.slice(0, 255) || 'evidence';
}

/**
 * Upload evidence (staff JWT or reporter X-Report-Token; see routes).
 */
export async function uploadEvidence(
	access: EvidenceAccess,
	reportId: string,
	preloadedReport: IReport | undefined,
	file: UploadedEvidenceFile | undefined,
): Promise<ServiceResult> {
	const report = preloadedReport ?? (await loadReport(reportId));

	if (
		['rejected', 'removed', 'archived', 'resolved'].includes(report.status)
	) {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			'শেষ হয়ে যাওয়া নথিতে প্রমাণ যোগ করা যাবে না।',
			true,
			true,
			'REPORT_CLOSED',
		);
	}
	const existingCount = await Evidence.countDocuments({
		reportId: report._id,
	});
	if (existingCount >= Constants.EVIDENCE.MAX_PER_REPORT) {
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			`একটি নথিতে সর্বোচ্চ ${Constants.EVIDENCE.MAX_PER_REPORT}টি প্রমাণ যোগ করা যাবে।`,
			true,
			true,
			'EVIDENCE_LIMIT_REACHED',
		);
	}

	if (!file || file.size === 0) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'কোনো ফাইল আপলোড করা হয়নি।',
			true,
			true,
			'FILE_REQUIRED',
		);
	}

	// Verify the real file type from magic bytes; the declared MIME and
	// the filename extension are not trusted.
	const detected = detectFileType(file.buffer, file.mimetype);
	if (!detected || detected.mimeType !== file.mimetype) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'ফাইলের ধরন যাচাই করা যায়নি। আসল ছবি, PDF, নথি, অডিও বা ভিডিও ফাইল দিন।',
			true,
			true,
			'FILE_TYPE_MISMATCH',
		);
	}

	const stored = await storeEvidenceFile(file.buffer, detected);
	const evidenceId = new Types.ObjectId();
	let evidence: IEvidence;
	try {
		evidence = await Evidence.create({
			_id: evidenceId,
			reportId: report._id,
			type: detected.kind,
			url: downloadPath(evidenceId.toString()),
			filename: stored.filename,
			originalFilename: sanitiseOriginalFilename(file.originalname),
			fileSize: file.size,
			mimeType: detected.mimeType,
			storageProvider: stored.provider,
			storageKey: stored.storageKey,
			verified: false,
		});
	} catch (err) {
		// Do not leave an orphaned stored file behind.
		await deleteEvidenceFile({
			provider: stored.provider,
			storageKey: stored.storageKey,
			filename: stored.filename,
		}).catch(() => undefined);
		throw err;
	}

	// Concurrent uploads could race past the pre-check; enforce the cap
	// again after insert and roll back this file if it exceeded it.
	const totalAfter = await Evidence.countDocuments({
		reportId: report._id,
	});
	if (totalAfter > Constants.EVIDENCE.MAX_PER_REPORT) {
		await evidence.deleteOne().catch(() => undefined);
		await deleteEvidenceFile({
			provider: stored.provider,
			storageKey: stored.storageKey,
			filename: stored.filename,
		}).catch(() => undefined);
		throw new ApiError(
			Constants.HTTP_STATUS.CONFLICT,
			`একটি নথিতে সর্বোচ্চ ${Constants.EVIDENCE.MAX_PER_REPORT}টি প্রমাণ যোগ করা যাবে।`,
			true,
			true,
			'EVIDENCE_LIMIT_REACHED',
		);
	}

	if (access.user) {
		await writeAuditLog({
			userId: access.user.id,
			action: 'evidence:upload',
			targetType: 'evidence',
			targetId: evidence._id.toString(),
			details: { reportId: report._id.toString() },
			ipAddress: access.ipAddress,
			userAgent: access.userAgent,
		});
	}

	return {
		status: Constants.HTTP_STATUS.CREATED,
		data: serializeEvidence(evidence),
		message: 'প্রমাণ সফলভাবে আপলোড হয়েছে',
	};
}

/**
 * List evidence for a report (staff JWT or reporter X-Report-Token).
 */
export async function listEvidence(
	reportId: string,
	preloadedReport: IReport | undefined,
	query: { page: number; limit: number; skip: number; verified?: string },
): Promise<ServiceResult> {
	const report = preloadedReport ?? (await loadReport(reportId));
	const { page, limit, skip } = query;
	const filters: Record<string, unknown> = { reportId: report._id };
	const verified = query.verified;
	if (verified === 'true') filters.verified = true;
	if (verified === 'false') filters.verified = false;
	const [evidence, total] = await Promise.all([
		Evidence.find(filters)
			.sort({ createdAt: -1 })
			.skip(skip)
			.limit(limit)
			.exec(),
		Evidence.countDocuments(filters),
	]);
	return {
		data: evidence.map(serializeEvidence),
		meta: paginationMeta(page, limit, total),
	};
}

/**
 * Controlled evidence download (staff JWT or reporter X-Report-Token).
 * Local files are streamed as attachments; Cloudinary assets redirect to a
 * short-lived signed URL. Nothing is served from a public static path.
 */
export type EvidenceDownload =
	| { kind: 'redirect'; url: string }
	| { kind: 'file'; filePath: string; mimeType: string; filename: string };

export async function downloadEvidence(
	access: EvidenceAccess,
	id: string,
): Promise<EvidenceDownload> {
	if (!Types.ObjectId.isValid(String(id))) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রমাণ পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const evidence = await Evidence.findById(id);
	if (!evidence) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রমাণ পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const report = await loadReport(evidence.reportId.toString());
	const isPublicEvidence =
		evidence.visibility === 'redacted_public' &&
		evidence.verified === true &&
		report.status === 'published';
	if (!isPublicEvidence) assertEvidenceAccess(access, report);

	const extension = path.extname(evidence.filename).replace('.', '') || 'bin';

	if (evidence.storageProvider === 'cloudinary' && evidence.storageKey) {
		const signedUrl = cloudinarySignedDownloadUrl(evidence.storageKey, {
			kind: evidence.type,
			extension,
		});
		return { kind: 'redirect', url: signedUrl };
	}

	const filePath = localEvidencePath(
		evidence.storageKey || evidence.filename,
	);
	try {
		await fs.access(filePath);
	} catch {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রমাণের ফাইলটি পাওয়া যায়নি।',
			true,
			true,
			'EVIDENCE_FILE_MISSING',
		);
	}
	return {
		kind: 'file',
		filePath,
		mimeType: evidence.mimeType,
		filename: evidence.filename,
	};
}

const verifyEvidenceSchema = z
	.object({
		verified: z.boolean(),
		visibility: z.enum(['private', 'redacted_public']).optional(),
		note: z.string().trim().max(2000).optional(),
	})
	.strict();

async function loadEvidenceAndReport(id: string) {
	if (!Types.ObjectId.isValid(id)) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রমাণ পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	const evidence = await Evidence.findById(id);
	if (!evidence) {
		throw new ApiError(
			Constants.HTTP_STATUS.NOT_FOUND,
			'প্রমাণ পাওয়া যায়নি।',
			true,
			true,
			'NOT_FOUND',
		);
	}
	return evidence;
}

/**
 * Verify evidence (staff; Moderators only for their assigned reports).
 * Input is validated before any mutation.
 */
export async function verifyEvidence(
	actor: ActorContext,
	id: string,
	body: unknown,
): Promise<ServiceResult> {
	const parsed = verifyEvidenceSchema.safeParse(body);
	if (!parsed.success) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'verified মানটি true অথবা false হতে হবে।',
			parsed.error.errors.map((e) => ({
				field: e.path.join('.'),
				message: e.message,
			})),
			true,
			'VALIDATION_ERROR',
		);
	}

	const evidence = await loadEvidenceAndReport(id);
	const report = await loadReport(evidence.reportId.toString());
	// Staff-only endpoint (authenticate ran); enforce assignment scope.
	assertEvidenceAccess(actor, report);

	if (parsed.data.visibility === 'redacted_public' && !parsed.data.verified) {
		throw new ApiError(
			Constants.HTTP_STATUS.BAD_REQUEST,
			'যাচাই ছাড়া প্রমাণ প্রকাশযোগ্য করা যাবে না।',
			true,
			true,
			'VALIDATION_ERROR',
		);
	}
	evidence.verified = parsed.data.verified;
	if (parsed.data.visibility) {
		evidence.visibility = parsed.data.visibility;
	}
	if (!parsed.data.verified) evidence.visibility = 'private';
	if (parsed.data.verified) {
		evidence.verifiedBy = new Types.ObjectId(actor.user!.id);
		evidence.verifiedAt = new Date();
	} else {
		// Un-verifying clears the verifier stamp entirely.
		evidence.verifiedBy = undefined;
		evidence.verifiedAt = undefined;
	}
	await evidence.save();

	await writeAuditLog({
		userId: actor.user!.id,
		action: 'evidence:verify',
		targetType: 'evidence',
		targetId: evidence._id.toString(),
		details: {
			verified: parsed.data.verified,
			visibility: evidence.visibility,
			reportId: evidence.reportId.toString(),
		},
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: serializeEvidence(evidence),
	};
}

/**
 * Delete evidence (Admin only). The stored file is removed first; if that
 * fails the record is kept and the error is reported honestly.
 */
export async function deleteEvidence(
	actor: ActorContext,
	id: string,
): Promise<ServiceResult> {
	const evidence = await loadEvidenceAndReport(id);

	try {
		await deleteEvidenceFile({
			provider: evidence.storageProvider,
			storageKey: evidence.storageKey,
			filename: evidence.filename,
		});
	} catch {
		throw new ApiError(
			502,
			'প্রমাণের ফাইল মুছতে সমস্যা হয়েছে। আবার চেষ্টা করুন।',
			true,
			true,
			'EVIDENCE_STORAGE_FAILED',
		);
	}

	const evidenceId = evidence._id.toString();
	const reportId = evidence.reportId.toString();
	await evidence.deleteOne();

	await writeAuditLog({
		userId: actor.user!.id,
		action: 'evidence:delete',
		targetType: 'evidence',
		targetId: evidenceId,
		details: { reportId },
		ipAddress: actor.ipAddress,
		userAgent: actor.userAgent,
	});

	return {
		data: null,
		message: 'প্রমাণ মুছে ফেলা হয়েছে।',
	};
}

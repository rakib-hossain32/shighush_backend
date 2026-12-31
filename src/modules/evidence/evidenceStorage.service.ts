import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import config from '@/shared/config/environment';
import ApiError from '@/shared/errors/ApiError';
import type { DetectedFileType } from '@/shared/lib/fileType';

/**
 * Evidence file storage abstraction.
 *
 * - CLOUDINARY_URL configured  → Cloudinary, uploaded as `authenticated`
 *   (private) assets; downloads go through a short-lived signed URL issued
 *   only after the controlled download endpoint authorises the request.
 * - Not configured, local dev  → local disk under `uploads/evidence/`,
 *   served only through the controlled download endpoint (no static
 *   `/uploads` exposure).
 * - Not configured, production/serverless → honest 503
 *   EVIDENCE_STORAGE_NOT_CONFIGURED. Files are never silently dropped
 *   while reporting success.
 */

export type StorageProvider = 'local' | 'cloudinary';

export interface StoredEvidenceFile {
	provider: StorageProvider;
	/** Local: filename inside uploads/evidence. Cloudinary: public_id. */
	storageKey: string;
	filename: string;
}

const LOCAL_UPLOADS_DIR = path.join(process.cwd(), 'uploads', 'evidence');

let cloudinaryConfigured = false;
function ensureCloudinary(): void {
	if (cloudinaryConfigured || !config.cloudinaryUrl) return;
	// Parse cloudinary://<api_key>:<api_secret>@<cloud_name> ourselves so
	// config stays the single source; values are never logged.
	try {
		const url = new URL(config.cloudinaryUrl);
		if (url.protocol !== 'cloudinary:' || !url.hostname) {
			throw new Error('malformed');
		}
		cloudinary.config({
			cloud_name: url.hostname,
			api_key: decodeURIComponent(url.username),
			api_secret: decodeURIComponent(url.password),
			secure: true,
		});
		cloudinaryConfigured = true;
	} catch {
		throw new ApiError(
			503,
			'প্রমাণ সংরক্ষণের ব্যবস্থা সঠিকভাবে চালু হয়নি।',
			true,
			true,
			'EVIDENCE_STORAGE_NOT_CONFIGURED',
		);
	}
}

export function evidenceStorageProvider(): StorageProvider | null {
	if (config.cloudinaryUrl) return 'cloudinary';
	if (config.isProduction || process.env.VERCEL) return null;
	return 'local';
}

export function assertEvidenceStorageConfigured(): StorageProvider {
	const provider = evidenceStorageProvider();
	if (!provider) {
		throw new ApiError(
			503,
			'প্রমাণ সংরক্ষণের ব্যবস্থা এখনো চালু হয়নি। পরে আবার চেষ্টা করুন।',
			true,
			true,
			'EVIDENCE_STORAGE_NOT_CONFIGURED',
		);
	}
	return provider;
}

function cloudinaryResourceType(kind: DetectedFileType['kind']): string {
	if (kind === 'image') return 'image';
	if (kind === 'video' || kind === 'audio') return 'video';
	return 'raw';
}

export async function storeEvidenceFile(
	buffer: Buffer,
	detected: DetectedFileType,
): Promise<StoredEvidenceFile> {
	const provider = assertEvidenceStorageConfigured();
	const filename = `${randomUUID()}.${detected.extension}`;

	if (provider === 'local') {
		await fs.mkdir(LOCAL_UPLOADS_DIR, { recursive: true });
		await fs.writeFile(path.join(LOCAL_UPLOADS_DIR, filename), buffer, {
			flag: 'wx',
		});
		return { provider, storageKey: filename, filename };
	}

	ensureCloudinary();
	const publicId = `shighush/evidence/${filename.replace(/\.[^.]+$/, '')}`;
	const result = await new Promise<{ public_id: string }>(
		(resolve, reject) => {
			const stream = cloudinary.uploader.upload_stream(
				{
					public_id: publicId,
					resource_type: cloudinaryResourceType(detected.kind) as
						| 'image'
						| 'video'
						| 'raw',
					type: 'authenticated',
					overwrite: false,
				},
				(error, uploadResult) => {
					if (error || !uploadResult) {
						reject(
							error instanceof Error
								? error
								: new Error('Cloudinary upload failed'),
						);
					} else {
						resolve(uploadResult);
					}
				},
			);
			stream.end(buffer);
		},
	).catch(() => {
		throw new ApiError(
			502,
			'প্রমাণ সংরক্ষণ করা যায়নি। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
			true,
			true,
			'EVIDENCE_STORAGE_FAILED',
		);
	});
	return { provider, storageKey: result.public_id, filename };
}

/** Resolve a local storage key to an absolute path, rejecting traversal. */
export function localEvidencePath(storageKey: string): string {
	const filename = path.basename(storageKey);
	const resolved = path.resolve(LOCAL_UPLOADS_DIR, filename);
	if (!resolved.startsWith(path.resolve(LOCAL_UPLOADS_DIR) + path.sep)) {
		throw new ApiError(400, 'অবৈধ ফাইল।', true, true, 'INVALID_FILE');
	}
	return resolved;
}

/**
 * Short-lived signed Cloudinary download URL for an authenticated asset.
 * Only call after the download request has been authorised.
 */
export function cloudinarySignedDownloadUrl(
	storageKey: string,
	detected: { kind: DetectedFileType['kind']; extension: string },
): string {
	ensureCloudinary();
	return cloudinary.utils.private_download_url(
		storageKey,
		detected.extension,
		{
			resource_type: cloudinaryResourceType(detected.kind),
			type: 'authenticated',
			expires_at: Math.floor(Date.now() / 1000) + 5 * 60,
			attachment: true,
		},
	);
}

export async function deleteEvidenceFile(file: {
	provider?: string;
	storageKey?: string;
	filename: string;
}): Promise<void> {
	const provider = file.provider === 'cloudinary' ? 'cloudinary' : 'local';
	if (provider === 'local') {
		const filePath = localEvidencePath(file.storageKey || file.filename);
		try {
			await fs.unlink(filePath);
		} catch (err) {
			// Already gone is fine; anything else must surface honestly.
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
		}
		return;
	}
	ensureCloudinary();
	if (!file.storageKey) return;
	// Resource type is not stored separately; try each — destroy is a no-op
	// ("not found") for the wrong type.
	for (const resourceType of ['image', 'video', 'raw']) {
		const result = (await cloudinary.uploader.destroy(file.storageKey, {
			resource_type: resourceType,
			type: 'authenticated',
			invalidate: true,
		})) as { result?: string };
		if (result.result === 'ok') return;
	}
}

/**
 * Read a stored evidence file's bytes (original or derivative). Used to
 * build the metadata-stripped public derivative; the bytes never leave
 * the server except through the authorised download endpoint.
 */
export async function readEvidenceFile(file: {
	provider?: string;
	storageKey?: string;
	filename: string;
	kind: DetectedFileType['kind'];
}): Promise<Buffer> {
	const provider = file.provider === 'cloudinary' ? 'cloudinary' : 'local';
	if (provider === 'local') {
		return fs.readFile(localEvidencePath(file.storageKey || file.filename));
	}
	if (!file.storageKey) {
		throw new ApiError(
			502,
			'প্রমাণের ফাইল পড়া যায়নি।',
			true,
			true,
			'EVIDENCE_STORAGE_FAILED',
		);
	}
	const extension = file.filename.split('.').pop() || 'bin';
	const url = cloudinarySignedDownloadUrl(file.storageKey, {
		kind: file.kind,
		extension,
	});
	const response = await fetch(url).catch(() => null);
	if (!response || !response.ok) {
		throw new ApiError(
			502,
			'প্রমাণের ফাইল পড়া যায়নি।',
			true,
			true,
			'EVIDENCE_STORAGE_FAILED',
		);
	}
	return Buffer.from(await response.arrayBuffer());
}

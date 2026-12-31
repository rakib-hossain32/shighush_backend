import multer from 'multer';
import ApiError from '@/shared/errors/ApiError';
import { Constants } from '@/shared/config/constants';
import {
	ALLOWED_UPLOAD_MIME_TYPES,
	MAX_EVIDENCE_FILE_SIZE,
} from '@/shared/lib/fileType';

/**
 * Evidence uploads are always received into memory first (works the same on
 * local disk and serverless). The controller then verifies the file's magic
 * bytes and hands it to the storage abstraction
 * (modules/evidence/evidenceStorage.service.ts) — multer never writes to disk and
 * `req.file.filename` is never relied upon.
 */
const fileFilter: multer.Options['fileFilter'] = (_req, file, cb) => {
	if (
		(ALLOWED_UPLOAD_MIME_TYPES as readonly string[]).includes(file.mimetype)
	) {
		cb(null, true);
	} else {
		cb(
			new ApiError(
				Constants.HTTP_STATUS.BAD_REQUEST,
				'এই ধরনের ফাইল আপলোড করা যাবে না। ছবি, PDF, নথি, অডিও বা ভিডিও দিন।',
				true,
				true,
				'FILE_TYPE_NOT_ALLOWED',
			),
		);
	}
};

export const upload = multer({
	storage: multer.memoryStorage(),
	fileFilter,
	limits: {
		fileSize: MAX_EVIDENCE_FILE_SIZE,
		files: 1,
		fields: 5,
		fieldSize: 10 * 1024,
	},
});

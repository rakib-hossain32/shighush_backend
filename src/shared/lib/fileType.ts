/**
 * Magic-byte file type detection for evidence uploads.
 *
 * The client-supplied MIME type and filename extension are never trusted on
 * their own: the actual leading bytes must match an allowed type, and the
 * stored extension/MIME are derived from the detected type.
 */

export type EvidenceFileKind = 'document' | 'image' | 'audio' | 'video';

export interface DetectedFileType {
	mimeType: string;
	extension: string;
	kind: EvidenceFileKind;
}

const DOCX_MIME =
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function startsWith(buffer: Buffer, bytes: number[], offset = 0): boolean {
	if (buffer.length < offset + bytes.length) return false;
	return bytes.every((byte, i) => buffer[offset + i] === byte);
}

function asciiAt(buffer: Buffer, text: string, offset = 0): boolean {
	if (buffer.length < offset + text.length) return false;
	return buffer.toString('latin1', offset, offset + text.length) === text;
}

/**
 * Detect the real type from magic bytes. `declaredMime` is only used to
 * disambiguate container formats (a ZIP container is accepted solely when
 * the client declares DOCX; note a renamed ZIP can still pass this check —
 * it is stored/served as an attachment with nosniff, never executed).
 */
export function detectFileType(
	buffer: Buffer,
	declaredMime: string,
): DetectedFileType | null {
	if (startsWith(buffer, [0xff, 0xd8, 0xff])) {
		return { mimeType: 'image/jpeg', extension: 'jpg', kind: 'image' };
	}
	if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return { mimeType: 'image/png', extension: 'png', kind: 'image' };
	}
	if (asciiAt(buffer, 'RIFF') && asciiAt(buffer, 'WEBP', 8)) {
		return { mimeType: 'image/webp', extension: 'webp', kind: 'image' };
	}
	if (asciiAt(buffer, '%PDF-')) {
		return {
			mimeType: 'application/pdf',
			extension: 'pdf',
			kind: 'document',
		};
	}
	// Legacy Office (OLE2 compound file)
	if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
		return {
			mimeType: 'application/msword',
			extension: 'doc',
			kind: 'document',
		};
	}
	// ZIP container — only accepted as DOCX when declared as such
	if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) && declaredMime === DOCX_MIME) {
		return { mimeType: DOCX_MIME, extension: 'docx', kind: 'document' };
	}
	// MP3: ID3 tag or MPEG audio frame sync
	if (
		asciiAt(buffer, 'ID3') ||
		(buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
	) {
		return { mimeType: 'audio/mpeg', extension: 'mp3', kind: 'audio' };
	}
	if (asciiAt(buffer, 'RIFF') && asciiAt(buffer, 'WAVE', 8)) {
		return { mimeType: 'audio/wav', extension: 'wav', kind: 'audio' };
	}
	if (asciiAt(buffer, 'OggS')) {
		return { mimeType: 'audio/ogg', extension: 'ogg', kind: 'audio' };
	}
	// MP4/MOV family: ftyp box at offset 4
	if (asciiAt(buffer, 'ftyp', 4)) {
		return { mimeType: 'video/mp4', extension: 'mp4', kind: 'video' };
	}
	// WebM/Matroska EBML header
	if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
		return { mimeType: 'video/webm', extension: 'webm', kind: 'video' };
	}
	// MPEG program stream
	if (startsWith(buffer, [0x00, 0x00, 0x01, 0xba])) {
		return { mimeType: 'video/mpeg', extension: 'mpeg', kind: 'video' };
	}
	return null;
}

export const ALLOWED_UPLOAD_MIME_TYPES = [
	'image/jpeg',
	'image/png',
	'image/webp',
	'application/pdf',
	'application/msword',
	DOCX_MIME,
	'audio/mpeg',
	'audio/wav',
	'audio/ogg',
	'video/mp4',
	'video/mpeg',
	'video/webm',
] as const;

export const MAX_EVIDENCE_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

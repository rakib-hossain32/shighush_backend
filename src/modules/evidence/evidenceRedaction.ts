/**
 * Metadata stripping for the public ("redacted") evidence derivative.
 *
 * The public download must NEVER serve the uploaded original: camera
 * EXIF (GPS, device, timestamps), XMP, PNG text chunks and WebP
 * EXIF/XMP chunks can identify the reporter. When a moderator marks
 * evidence `redacted_public`, the backend produces a separate stored
 * derivative with those metadata segments removed (pixel data is
 * copied byte-for-byte; visible content remains the moderator's
 * redaction decision) and only that derivative is served publicly.
 *
 * Only JPEG/PNG/WebP can be stripped reliably with this dependency-free
 * segment/chunk filter. Anything else (PDF, DOC/DOCX, audio, video)
 * returns null and the caller must refuse the public marking honestly
 * instead of flagging the original as "redacted".
 */

export const REDACTABLE_IMAGE_MIME_TYPES = [
	'image/jpeg',
	'image/png',
	'image/webp',
] as const;

export function isRedactableImage(mimeType: string): boolean {
	return (REDACTABLE_IMAGE_MIME_TYPES as readonly string[]).includes(
		mimeType,
	);
}

/**
 * Return a metadata-stripped copy, or null when the buffer is not a
 * well-formed image of a supported type.
 */
export function stripImageMetadata(
	buffer: Buffer,
	mimeType: string,
): Buffer | null {
	switch (mimeType) {
		case 'image/jpeg':
			return stripJpeg(buffer);
		case 'image/png':
			return stripPng(buffer);
		case 'image/webp':
			return stripWebp(buffer);
		default:
			return null;
	}
}

/**
 * JPEG: walk marker segments up to SOS and drop APP1–APP15 (EXIF,
 * XMP, ICC, maker notes, …) and COM (comment) segments. APP0 (JFIF
 * header, no personal data) and all coding segments are kept; the
 * entropy-coded scan after SOS is copied verbatim.
 */
function stripJpeg(buffer: Buffer): Buffer | null {
	if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
		return null;
	}
	const parts: Buffer[] = [buffer.subarray(0, 2)];
	let offset = 2;
	while (offset < buffer.length) {
		// Markers are 0xFF-prefixed; padding 0xFF bytes may precede one.
		if (buffer[offset] !== 0xff) return null;
		let markerOffset = offset;
		while (markerOffset < buffer.length && buffer[markerOffset] === 0xff) {
			markerOffset += 1;
		}
		if (markerOffset >= buffer.length) return null;
		const marker = buffer[markerOffset];
		// SOS: the rest of the file is scan data (+ EOI) — copy verbatim.
		if (marker === 0xda) {
			parts.push(buffer.subarray(offset));
			return Buffer.concat(parts);
		}
		// Standalone markers carry no length field.
		if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
			parts.push(buffer.subarray(offset, markerOffset + 1));
			offset = markerOffset + 1;
			continue;
		}
		if (marker === 0xd9) {
			parts.push(buffer.subarray(offset, markerOffset + 1));
			return Buffer.concat(parts);
		}
		if (markerOffset + 3 > buffer.length) return null;
		const segmentLength = buffer.readUInt16BE(markerOffset + 1);
		if (segmentLength < 2) return null;
		const segmentEnd = markerOffset + 1 + segmentLength;
		if (segmentEnd > buffer.length) return null;
		const isAppSegment = marker >= 0xe1 && marker <= 0xef;
		const isComment = marker === 0xfe;
		if (!isAppSegment && !isComment) {
			parts.push(buffer.subarray(offset, segmentEnd));
		}
		offset = segmentEnd;
	}
	// No SOS/EOI found — not a complete JPEG we can vouch for.
	return null;
}

/**
 * PNG: keep only rendering chunks. eXIf and every text/time chunk
 * (tEXt, iTXt, zTXt, tIME, …) are dropped.
 */
const PNG_KEEP_CHUNKS = new Set([
	'IHDR',
	'PLTE',
	'tRNS',
	'gAMA',
	'cHRM',
	'sRGB',
	'IDAT',
	'IEND',
]);

function stripPng(buffer: Buffer): Buffer | null {
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (
		buffer.length < 8 ||
		!signature.every((byte, index) => buffer[index] === byte)
	) {
		return null;
	}
	const parts: Buffer[] = [buffer.subarray(0, 8)];
	let offset = 8;
	let sawIhdr = false;
	let sawIdat = false;
	let sawIend = false;
	while (offset + 12 <= buffer.length) {
		const dataLength = buffer.readUInt32BE(offset);
		const type = buffer.toString('latin1', offset + 4, offset + 8);
		const chunkEnd = offset + 12 + dataLength;
		if (chunkEnd > buffer.length) return null;
		if (type === 'IHDR') sawIhdr = true;
		if (type === 'IDAT') sawIdat = true;
		if (PNG_KEEP_CHUNKS.has(type)) {
			parts.push(buffer.subarray(offset, chunkEnd));
		}
		offset = chunkEnd;
		if (type === 'IEND') {
			sawIend = true;
			break;
		}
	}
	if (!sawIhdr || !sawIdat || !sawIend) return null;
	return Buffer.concat(parts);
}

/**
 * WebP: drop EXIF/XMP RIFF chunks, clear their VP8X feature flags and
 * rewrite the RIFF size.
 */
function stripWebp(buffer: Buffer): Buffer | null {
	if (
		buffer.length < 12 ||
		buffer.toString('latin1', 0, 4) !== 'RIFF' ||
		buffer.toString('latin1', 8, 12) !== 'WEBP'
	) {
		return null;
	}
	const parts: Buffer[] = [];
	let offset = 12;
	let sawImageChunk = false;
	while (offset + 8 <= buffer.length) {
		const type = buffer.toString('latin1', offset, offset + 4);
		const dataLength = buffer.readUInt32LE(offset + 4);
		const paddedLength = dataLength + (dataLength % 2);
		const chunkEnd = offset + 8 + paddedLength;
		if (chunkEnd > buffer.length) return null;
		if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') {
			sawImageChunk = true;
		}
		if (type !== 'EXIF' && type !== 'XMP ') {
			const chunk = Buffer.from(buffer.subarray(offset, chunkEnd));
			if (type === 'VP8X' && dataLength >= 1) {
				// Clear EXIF (0x08) and XMP (0x04) feature flags.
				chunk[8] &= ~(0x08 | 0x04);
			}
			parts.push(chunk);
		}
		offset = chunkEnd;
	}
	if (!sawImageChunk) return null;
	const body = Buffer.concat(parts);
	const header = Buffer.alloc(12);
	header.write('RIFF', 0, 'latin1');
	header.writeUInt32LE(4 + body.length, 4);
	header.write('WEBP', 8, 'latin1');
	return Buffer.concat([header, body]);
}

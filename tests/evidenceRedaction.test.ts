import { describe, expect, it } from 'vitest';
import {
	isRedactableImage,
	stripImageMetadata,
} from '@/modules/evidence/evidenceRedaction';

function jpegSegment(marker: number, payload: Buffer): Buffer {
	const header = Buffer.alloc(4);
	header[0] = 0xff;
	header[1] = marker;
	header.writeUInt16BE(payload.length + 2, 2);
	return Buffer.concat([header, payload]);
}

function jpegWithExif(): Buffer {
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		jpegSegment(0xe1, Buffer.from('Exif\0\0GPS-SECRET-MARKER', 'latin1')),
		jpegSegment(0xfe, Buffer.from('comment-secret', 'latin1')),
		jpegSegment(0xe0, Buffer.from('JFIF\0', 'latin1')),
		jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00])),
		Buffer.from([0x11, 0x22, 0xff, 0xd9]),
	]);
}

function pngChunk(type: string, data: Buffer): Buffer {
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length, 0);
	chunk.write(type, 4, 'latin1');
	data.copy(chunk, 8);
	return chunk;
}

function pngWithText(): Buffer {
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk('IHDR', Buffer.alloc(13)),
		pngChunk('tEXt', Buffer.from('GPS\0GPS-SECRET-MARKER', 'latin1')),
		pngChunk('eXIf', Buffer.from('GPS-SECRET-MARKER', 'latin1')),
		pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x01, 0x02])),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

function webpChunk(type: string, data: Buffer): Buffer {
	const padded = data.length + (data.length % 2);
	const chunk = Buffer.alloc(8 + padded);
	chunk.write(type, 0, 'latin1');
	chunk.writeUInt32LE(data.length, 4);
	data.copy(chunk, 8);
	return chunk;
}

function webpWithExif(): Buffer {
	const vp8x = Buffer.alloc(10);
	vp8x[0] = 0x08 | 0x04; // EXIF + XMP flags
	const body = Buffer.concat([
		webpChunk('VP8X', vp8x),
		webpChunk('VP8L', Buffer.from([0x2f, 0x00, 0x00, 0x00])),
		webpChunk('EXIF', Buffer.from('GPS-SECRET-MARKER', 'latin1')),
		webpChunk('XMP ', Buffer.from('xmp-secret', 'latin1')),
	]);
	const header = Buffer.alloc(12);
	header.write('RIFF', 0, 'latin1');
	header.writeUInt32LE(4 + body.length, 4);
	header.write('WEBP', 8, 'latin1');
	return Buffer.concat([header, body]);
}

describe('evidence metadata stripping (public derivative)', () => {
	it('strips JPEG EXIF (APP1) and comments, keeps image data', () => {
		const original = jpegWithExif();
		const stripped = stripImageMetadata(original, 'image/jpeg');
		expect(stripped).not.toBeNull();
		expect(stripped!.toString('latin1')).not.toContain('GPS-SECRET-MARKER');
		expect(stripped!.toString('latin1')).not.toContain('comment-secret');
		expect(stripped!.toString('latin1')).toContain('JFIF');
		expect(stripped!.length).toBeLessThan(original.length);
		expect(stripped![0]).toBe(0xff);
		expect(stripped![1]).toBe(0xd8);
	});

	it('strips PNG tEXt/eXIf chunks, keeps IHDR/IDAT/IEND', () => {
		const stripped = stripImageMetadata(pngWithText(), 'image/png');
		expect(stripped).not.toBeNull();
		const text = stripped!.toString('latin1');
		expect(text).not.toContain('GPS-SECRET-MARKER');
		expect(text).toContain('IHDR');
		expect(text).toContain('IDAT');
		expect(text).toContain('IEND');
	});

	it('strips WebP EXIF/XMP chunks and clears VP8X flags', () => {
		const stripped = stripImageMetadata(webpWithExif(), 'image/webp');
		expect(stripped).not.toBeNull();
		const text = stripped!.toString('latin1');
		expect(text).not.toContain('GPS-SECRET-MARKER');
		expect(text).not.toContain('xmp-secret');
		expect(text).toContain('VP8L');
		// RIFF size matches the new length; VP8X flags cleared.
		expect(stripped!.readUInt32LE(4)).toBe(stripped!.length - 8);
		expect(stripped![20] & (0x08 | 0x04)).toBe(0);
	});

	it('refuses non-images and malformed images (null, never original)', () => {
		expect(isRedactableImage('application/pdf')).toBe(false);
		expect(isRedactableImage('image/jpeg')).toBe(true);
		expect(
			stripImageMetadata(Buffer.from('%PDF-1.7 secret'), 'application/pdf'),
		).toBeNull();
		expect(
			stripImageMetadata(Buffer.from([0xff, 0xd8, 0x00]), 'image/jpeg'),
		).toBeNull();
		expect(
			stripImageMetadata(Buffer.from('not a png at all'), 'image/png'),
		).toBeNull();
	});
});

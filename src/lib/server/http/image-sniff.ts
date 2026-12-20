/**
 * Identify a raster image from its first bytes. Used where image bytes come
 * from a third party (a media server's avatar) and are served on the app
 * origin: the upstream Content-Type is never trusted, because an SVG or
 * HTML body labelled as an image would run script in the app's origin.
 */
export type RasterImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export function sniffRasterImageType(body: Uint8Array): RasterImageType | null {
	if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
		return 'image/jpeg';
	}
	if (
		body.length >= 8 &&
		body[0] === 0x89 &&
		body[1] === 0x50 &&
		body[2] === 0x4e &&
		body[3] === 0x47 &&
		body[4] === 0x0d &&
		body[5] === 0x0a &&
		body[6] === 0x1a &&
		body[7] === 0x0a
	) {
		return 'image/png';
	}
	const ascii = (start: number, end: number) =>
		String.fromCharCode(...body.subarray(start, end));
	if (body.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
		return 'image/gif';
	}
	if (body.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
		return 'image/webp';
	}
	return null;
}

/** Headers for third-party image bytes served on the app origin. */
export function untrustedImageHeaders(contentType: RasterImageType): Record<string, string> {
	return {
		'Content-Type': contentType,
		'X-Content-Type-Options': 'nosniff',
		// Even if a browser rendered it as a document, nothing could run.
		'Content-Security-Policy': "default-src 'none'; sandbox",
		// Per-account image behind auth: no shared caches.
		'Cache-Control': 'private, max-age=86400'
	};
}

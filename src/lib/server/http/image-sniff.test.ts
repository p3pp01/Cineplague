import { describe, expect, it } from 'vitest';
import { sniffRasterImageType } from './image-sniff.js';

const bytes = (...values: Array<number | string>) =>
	new Uint8Array(
		values.flatMap((value) =>
			typeof value === 'string' ? [...value].map((c) => c.charCodeAt(0)) : [value]
		)
	);

describe('sniffRasterImageType', () => {
	it('recognises PNG, JPEG, GIF and WebP by their magic bytes', () => {
		expect(sniffRasterImageType(bytes(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('image/png');
		expect(sniffRasterImageType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
		expect(sniffRasterImageType(bytes('GIF89a', 1, 0))).toBe('image/gif');
		expect(sniffRasterImageType(bytes('RIFF', 0, 0, 0, 0, 'WEBPVP8 '))).toBe('image/webp');
	});

	it('refuses SVG, HTML and anything else, whatever the server called it', () => {
		expect(sniffRasterImageType(bytes('<svg onload="alert(1)"/>'))).toBeNull();
		expect(sniffRasterImageType(bytes('<!doctype html><script>alert(1)</script>'))).toBeNull();
		expect(sniffRasterImageType(bytes(0x89, 'PNX'))).toBeNull();
		expect(sniffRasterImageType(new Uint8Array())).toBeNull();
	});
});

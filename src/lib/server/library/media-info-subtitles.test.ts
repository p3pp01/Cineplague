import { describe, expect, it } from 'vitest';
import type { FFprobeStream } from './ffprobe.js';
import { subtitleCodecKind } from './ffprobe.js';
import { imageOnlySubtitleLanguages } from './media-info.js';

function stream(codec: string, language?: string): FFprobeStream {
	return {
		index: 0,
		codec_type: 'subtitle',
		codec_name: codec,
		tags: language ? { language } : {}
	} as FFprobeStream;
}

describe('subtitle track kinds', () => {
	it('classifies text and image codecs', () => {
		expect(subtitleCodecKind('ass')).toBe('text');
		expect(subtitleCodecKind('subrip')).toBe('text');
		expect(subtitleCodecKind('hdmv_pgs_subtitle')).toBe('image');
		expect(subtitleCodecKind('dvd_subtitle')).toBe('image');
		expect(subtitleCodecKind('eia_608')).toBeNull();
		expect(subtitleCodecKind(undefined)).toBeNull();
	});

	it('lists the languages whose tracks are all images', () => {
		expect(
			imageOnlySubtitleLanguages([
				stream('hdmv_pgs_subtitle', 'eng'),
				stream('hdmv_pgs_subtitle', 'eng'),
				stream('hdmv_pgs_subtitle', 'jpn'),
				stream('ass', 'jpn'),
				stream('subrip', 'ita'),
				stream('dvd_subtitle')
			])
		).toEqual(['eng']);
	});

	it('does not call an unknown codec an image track', () => {
		expect(
			imageOnlySubtitleLanguages([stream('hdmv_pgs_subtitle', 'eng'), stream('eia_608', 'eng')])
		).toEqual([]);
	});
});

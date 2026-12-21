import { describe, expect, it } from 'vitest';
import { embeddedSubtitleEntries } from './embedded-entries.js';

describe('embeddedSubtitleEntries', () => {
	it('marks languages with only image tracks', () => {
		const entries = embeddedSubtitleEntries([], {
			subtitleLanguages: ['eng', 'eng', 'jpn'],
			imageSubtitleLanguages: ['eng']
		});
		expect(entries.map((e) => [e.language, e.isImage])).toEqual([
			['en', true],
			['ja', false]
		]);
	});

	it('leaves out languages a subtitle file covers, and old media info has no image flag', () => {
		const entries = embeddedSubtitleEntries(['en'], { subtitleLanguages: ['eng', 'ita'] });
		expect(entries.map((e) => [e.language, e.isImage])).toEqual([['it', false]]);
		expect(embeddedSubtitleEntries([], null)).toEqual([]);
	});
});

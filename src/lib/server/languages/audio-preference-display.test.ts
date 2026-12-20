import { describe, it, expect, vi } from 'vitest';

vi.mock('./audio-preference-resolver', () => ({
	resolveAudioPreferenceForItem: vi.fn()
}));

import { buildAudioPreferenceDisplay } from './audio-preference-display';
import type { EffectiveAudioPreference } from './audio-preference';

function preference(overrides: Partial<EffectiveAudioPreference> = {}): EffectiveAudioPreference {
	return {
		preferOriginal: false,
		languages: [],
		originalLanguage: 'ja',
		mode: 'prefer',
		requireAll: false,
		...overrides
	};
}

describe('buildAudioPreferenceDisplay', () => {
	it('puts the original first when it is a listed language and preferOriginal is on', () => {
		const display = buildAudioPreferenceDisplay(
			preference({ preferOriginal: true, languages: ['it', 'ja'] }),
			[]
		);
		expect(display.languages.map((language) => language.tag)).toEqual(['ja', 'it']);
		expect(display.languages[0].isOriginal).toBe(true);
	});

	it('keeps the list order when the original is not listed (a dub was asked for)', () => {
		const display = buildAudioPreferenceDisplay(
			preference({ preferOriginal: true, languages: ['it', 'en'] }),
			[]
		);
		expect(display.languages.map((language) => language.tag)).toEqual(['it', 'en']);
	});

	it('shows the original alone when preferOriginal is on and nothing is listed', () => {
		const display = buildAudioPreferenceDisplay(preference({ preferOriginal: true }), []);
		expect(display.languages).toEqual([{ tag: 'ja', isOriginal: true, filesWithLanguage: 0 }]);
	});

	it('is empty when there is no preference at all', () => {
		const display = buildAudioPreferenceDisplay(preference({ originalLanguage: null }), [['jpn']]);
		expect(display.languages).toEqual([]);
		expect(display.fileLanguages).toEqual(['ja']);
	});

	it('counts probed files per language and ignores unknown audio', () => {
		const display = buildAudioPreferenceDisplay(preference({ languages: ['it', 'ja'] }), [
			['jpn', 'ita'],
			['jpn'],
			['und'],
			null
		]);
		expect(display.totalFiles).toBe(4);
		expect(display.probedFiles).toBe(2);
		expect(display.languages).toEqual([
			{ tag: 'it', isOriginal: false, filesWithLanguage: 1 },
			{ tag: 'ja', isOriginal: true, filesWithLanguage: 2 }
		]);
		expect(display.fileLanguages).toEqual(['ja', 'it']);
	});

	it('carries mode, requireAll and the upgrade target', () => {
		const display = buildAudioPreferenceDisplay(
			preference({
				languages: ['it'],
				mode: 'require',
				requireAll: true,
				upgradeTarget: 'it',
				upgradeAllowLowerQuality: true
			}),
			[]
		);
		expect(display.mode).toBe('require');
		expect(display.requireAll).toBe(true);
		expect(display.upgradeTarget).toBe('it');
		expect(display.upgradeAllowLowerQuality).toBe(true);
	});
});

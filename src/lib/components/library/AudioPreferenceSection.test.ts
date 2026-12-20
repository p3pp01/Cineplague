// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/svelte';
import AudioPreferenceSection from './AudioPreferenceSection.svelte';
import type { AudioPreferenceDisplay } from '#lib/shared/audio-preference-display.js';

function display(overrides: Partial<AudioPreferenceDisplay> = {}): AudioPreferenceDisplay {
	return {
		languages: [],
		originalLanguage: 'ja',
		mode: 'prefer',
		requireAll: false,
		upgradeTarget: null,
		upgradeAllowLowerQuality: false,
		totalFiles: 0,
		probedFiles: 0,
		fileLanguages: [],
		...overrides
	};
}

describe('AudioPreferenceSection', () => {
	afterEach(() => cleanup());

	it('lists the wanted languages with what the file has', () => {
		const { container } = render(AudioPreferenceSection, {
			props: {
				audio: display({
					languages: [
						{ tag: 'ja', isOriginal: true, filesWithLanguage: 1 },
						{ tag: 'it', isOriginal: false, filesWithLanguage: 0 }
					],
					upgradeTarget: 'it',
					totalFiles: 1,
					probedFiles: 1,
					fileLanguages: ['ja']
				}),
				profileName: 'Italian Default',
				source: 'default'
			}
		});
		const items = Array.from(container.querySelectorAll('li')).map((li) => li.textContent ?? '');
		expect(items[0]).toContain('Japanese');
		expect(items[0]).toContain('original');
		expect(items[0]).toContain('In the file');
		expect(items[1]).toContain('Italian');
		expect(items[1]).toContain('Not in the file');
		expect(items[1]).toContain('Upgrade target');
		expect(container.textContent).toContain('Italian Default');
		expect(container.textContent).toContain('default profile');
		expect(container.textContent).toContain('until Italian');
	});

	it('counts files for a series and says when audio is not measured', () => {
		const { container, unmount } = render(AudioPreferenceSection, {
			props: {
				audio: display({
					languages: [{ tag: 'it', isOriginal: false, filesWithLanguage: 3 }],
					totalFiles: 12,
					probedFiles: 10,
					fileLanguages: ['ja', 'it']
				})
			}
		});
		expect(container.querySelector('li')?.textContent).toContain('In 3 of 10 files');
		expect(container.textContent).toContain('10 of 12 files measured');
		unmount();

		const unmeasured = render(AudioPreferenceSection, {
			props: {
				audio: display({
					languages: [{ tag: 'it', isOriginal: false, filesWithLanguage: 0 }],
					totalFiles: 1
				})
			}
		});
		expect(unmeasured.container.querySelector('li')?.textContent).toContain('Not measured yet');
	});

	it('says any audio is fine without a preference and shows the shortfall badge', () => {
		const { container } = render(AudioPreferenceSection, {
			props: { audio: display(), audioShortfall: true }
		});
		expect(container.textContent).toContain('No audio preference');
		expect(container.textContent).toContain('Audio gap');
		expect(container.querySelectorAll('li')).toHaveLength(0);
	});
});

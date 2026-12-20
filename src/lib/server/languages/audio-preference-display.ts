/**
 * Turn a resolved audio preference plus the files' probed audio into the
 * read-only summary shown on movie/series pages.
 */

import { normalizeLanguageCode } from '#lib/shared/languages.js';
import type { AudioPreferenceDisplay } from '#lib/shared/audio-preference-display.js';
import {
	languageMatches,
	originalLanguageCounts,
	type EffectiveAudioPreference
} from './audio-preference';
import { resolveAudioPreferenceForItem } from './audio-preference-resolver';

function usableTags(tags: readonly (string | null | undefined)[] | null | undefined): string[] {
	return (tags ?? []).filter(
		(tag): tag is string =>
			typeof tag === 'string' && tag.trim() !== '' && tag.trim().toLowerCase() !== 'und'
	);
}

/**
 * Effective order mirrors the acquisition ranking: when the original language
 * counts as a preference (`originalLanguageCounts`) it comes first, then the
 * listed languages in order.
 */
export function buildAudioPreferenceDisplay(
	preference: EffectiveAudioPreference,
	fileAudioLanguages: ReadonlyArray<readonly (string | null | undefined)[] | null | undefined>
): AudioPreferenceDisplay {
	const original = preference.originalLanguage;
	const ordered: string[] = [];
	const push = (tag: string) => {
		if (!ordered.some((existing) => languageMatches(existing, tag))) ordered.push(tag);
	};
	if (original && originalLanguageCounts(preference)) push(original);
	for (const tag of preference.languages) push(tag);

	const probed = fileAudioLanguages.map(usableTags).filter((tags) => tags.length > 0);

	const fileLanguages: string[] = [];
	for (const tags of probed) {
		for (const tag of tags) {
			const canonical = normalizeLanguageCode(tag);
			if (!fileLanguages.some((existing) => languageMatches(existing, canonical))) {
				fileLanguages.push(canonical);
			}
		}
	}

	return {
		languages: ordered.map((tag) => ({
			tag,
			isOriginal: original !== null && languageMatches(tag, original),
			filesWithLanguage: probed.filter((tags) => tags.some((probe) => languageMatches(probe, tag)))
				.length
		})),
		originalLanguage: original,
		mode: preference.mode,
		requireAll: preference.requireAll === true,
		upgradeTarget: preference.upgradeTarget ?? null,
		upgradeAllowLowerQuality: preference.upgradeAllowLowerQuality === true,
		totalFiles: fileAudioLanguages.length,
		probedFiles: probed.length,
		fileLanguages
	};
}

/** Resolve the item's preference (same path as acquisition) and summarize it. */
export async function getAudioPreferenceDisplay(
	mediaType: 'movie' | 'series',
	itemId: string,
	fileAudioLanguages: ReadonlyArray<readonly (string | null | undefined)[] | null | undefined>
): Promise<AudioPreferenceDisplay> {
	const preference = await resolveAudioPreferenceForItem(mediaType, itemId);
	return buildAudioPreferenceDisplay(preference, fileAudioLanguages);
}

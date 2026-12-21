import { normalizeLanguageCode } from '#lib/shared/languages.js';

export interface EmbeddedSubtitleEntry {
	id: string;
	language: string;
	isForced: false;
	isHearingImpaired: false;
	format: 'embedded';
	isEmbedded: true;
	/** Every track of this language is an image (PGS, VobSub): not readable as text. */
	isImage: boolean;
}

/**
 * One entry per subtitle language inside the video, from the scan's media
 * info, leaving out languages a subtitle file already covers.
 */
export function embeddedSubtitleEntries(
	externalLanguages: readonly string[],
	mediaInfo:
		| { subtitleLanguages?: string[] | null; imageSubtitleLanguages?: string[] | null }
		| null
		| undefined
): EmbeddedSubtitleEntry[] {
	const seen = new Set(externalLanguages);
	const imageOnly = new Set((mediaInfo?.imageSubtitleLanguages ?? []).map(normalizeLanguageCode));
	const entries: EmbeddedSubtitleEntry[] = [];
	for (const lang of mediaInfo?.subtitleLanguages ?? []) {
		const language = normalizeLanguageCode(lang);
		if (seen.has(language)) continue;
		seen.add(language);
		entries.push({
			id: `embedded-${lang}`,
			language,
			isForced: false,
			isHearingImpaired: false,
			format: 'embedded',
			isEmbedded: true,
			isImage: imageOnly.has(language)
		});
	}
	return entries;
}

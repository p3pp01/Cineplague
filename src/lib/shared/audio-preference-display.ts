/**
 * Read-only summary of the audio preference in force for a movie or series,
 * shown on its details page next to the subtitle languages.
 *
 * Built server-side from the same resolved preference acquisition uses
 * (`resolveAudioPreferenceForItem`), so the page shows what search, grab and
 * upgrades actually apply - not the raw profile fields.
 */

export interface AudioPreferenceDisplayLanguage {
	/** Canonical language tag (the `original` placeholder already resolved). */
	tag: string;
	/** True when this is the title's original language. */
	isOriginal: boolean;
	/** Probed files whose audio has this language. */
	filesWithLanguage: number;
}

export interface AudioPreferenceDisplay {
	/** Wanted audio languages, most wanted first; empty = any audio is fine. */
	languages: AudioPreferenceDisplayLanguage[];
	/** The title's original language, when known. */
	originalLanguage: string | null;
	mode: 'prefer' | 'require';
	/** Every listed language must be in the file's audio. */
	requireAll: boolean;
	/** Language audio upgrades keep looking for; null = no audio upgrades. */
	upgradeTarget: string | null;
	upgradeAllowLowerQuality: boolean;
	/** Files on disk. */
	totalFiles: number;
	/** Files whose audio languages were measured (ffprobe, no `und`). */
	probedFiles: number;
	/** Every measured audio language across the files, first seen first. */
	fileLanguages: string[];
}

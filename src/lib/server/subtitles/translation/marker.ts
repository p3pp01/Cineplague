/**
 * The comment line an AI translation carries in `[Script Info]` of an ASS/SSA
 * file, so a rescan can tell the file is a translation even when its database
 * row is gone (a rename, a library rebuild).
 *
 *   ; Cinephage-AI-Translation: v1 source=en job=<id> model=<model>
 */

export const AI_TRANSLATION_MARKER = 'Cinephage-AI-Translation';

/** How much of a file to read when looking for the marker. */
export const AI_MARKER_SCAN_BYTES = 8192;

export interface AiTranslationMarker {
	sourceLanguage: string | null;
	jobId: string | null;
	model: string | null;
}

const MARKER_LINE = new RegExp(
	`^[^\\S\\r\\n]*;[^\\S\\r\\n]*${AI_TRANSLATION_MARKER}:[^\\S\\r\\n]*v1\\b(.*)$`,
	'm'
);

/** The marker of a subtitle's head, or null when it has none. */
export function parseAiTranslationMarker(text: string): AiTranslationMarker | null {
	const head = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	// Only in the header: a marker quoted in a dialogue line does not count.
	const events = head.search(/^\[Events\]/im);
	const match = MARKER_LINE.exec(events === -1 ? head : head.slice(0, events));
	if (!match) return null;
	const fields = new Map<string, string>();
	for (const [, key, value] of match[1].matchAll(/(\w+)=(\S+)/g)) fields.set(key, value);
	return {
		sourceLanguage: fields.get('source') ?? null,
		jobId: fields.get('job') ?? null,
		model: fields.get('model') ?? null
	};
}

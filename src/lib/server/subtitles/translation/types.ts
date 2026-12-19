/**
 * Shared types for AI subtitle translation.
 *
 * A subtitle file is parsed into translation units (one per ASS `Dialogue:`
 * line or SRT/VTT cue). Units with the same role and the same encoded text are
 * grouped and translated once; the result is written back into the original
 * lines so everything else in the file stays byte-identical.
 */

export type TranslatableFormat = 'srt' | 'ass' | 'ssa' | 'vtt';

/**
 * What a unit is, which decides whether and how it is translated.
 * - `dialogue`: spoken lines, translated with surrounding context.
 * - `sign`: on-screen text (typesetting), translated, tags untouched.
 * - `song`: an English translation of lyrics, translated as a song.
 * - `original`: lyrics in romaji/kanji or other original-language text, copied.
 * - `karaoke`: karaoke effect lines, copied.
 * - `drawing`: vector drawings (`\p1`), copied.
 * - `skip`: empty or tag-only lines, copied.
 */
export type UnitRole = 'dialogue' | 'sign' | 'song' | 'original' | 'karaoke' | 'drawing' | 'skip';

export const TRANSLATED_ROLES: ReadonlySet<UnitRole> = new Set(['dialogue', 'sign', 'song']);

export interface SubtitleUnit {
	/** Stable id within the document (`u<n>`). */
	id: string;
	/** Index of the first source line of this unit in `SubtitleDocument.lines`. */
	lineIndex: number;
	/** Number of file lines holding the text (1 for ASS, the cue's text lines for SRT/VTT). */
	lineCount: number;
	startMs: number;
	endMs: number;
	/** ASS style name ('' for SRT/VTT). */
	style: string;
	/** Raw text field exactly as in the file (ASS text field, or SRT lines joined with `\n`). */
	rawText: string;
	role: UnitRole;
	/** Who speaks, when the file says it (ASS `Name` field). */
	speaker?: string;
}

export interface SubtitleDocument {
	format: TranslatableFormat;
	/** The file split into lines, without line terminators. */
	lines: string[];
	/** Line terminator used by the file. */
	eol: '\n' | '\r\n';
	/** Whether the decoded text ended with a line terminator. */
	trailingEol: boolean;
	units: SubtitleUnit[];
	/** For ASS: the number of comma-separated fields before the text field. */
	assFieldsBeforeText?: number;
}

/**
 * A unit's text prepared for the model: formatting replaced by numbered tokens
 * (`⟦1⟧`), with the data needed to put the formatting back.
 */
export interface EncodedText {
	/** Leading override blocks / position tags, kept aside and never sent. */
	prefix: string;
	/** Text with inline formatting replaced by tokens. */
	text: string;
	/** Token number -> original markup. */
	tokens: Map<number, string>;
	/** Text without any formatting or tokens, for checks and dedupe stats. */
	plain: string;
	/** The source had a line break inside dialogue that was flattened. */
	hadBreak: boolean;
}

/** A set of units sharing role + encoded text, translated once. */
export interface TranslationGroup {
	/** Id sent to the model (`g<n>`). */
	id: string;
	role: UnitRole;
	/** Encoded text of the first unit (identical for all members). */
	encoded: EncodedText;
	unitIds: string[];
	startMs: number;
	endMs: number;
	/** Speaker of the first unit, when the file names it. */
	speaker?: string;
}

export interface TranslationBatch {
	kind: 'dialogue' | 'sign' | 'song';
	groups: TranslationGroup[];
}

export interface GlossaryEntry {
	source: string;
	target: string;
	kind: 'name' | 'place' | 'term' | 'other';
	note: string;
}

export interface TitleContext {
	title: string;
	originalTitle?: string | null;
	year?: number | null;
	genres?: string[];
	overview?: string | null;
	/** Series only. */
	season?: number | null;
	episode?: number | null;
	episodeTitle?: string | null;
	episodeOverview?: string | null;
	/** Known characters, e.g. from TMDB (name only; gender is not taken from cast). */
	characters?: string[];
}

/** Grammatical gender used for agreement in the target language. */
export type CharacterGender = 'female' | 'male' | 'group' | 'unknown';

/** One entry of the character sheet: who is who, for gender agreement and register. */
export interface CharacterEntry {
	name: string;
	gender: CharacterGender;
	/** Other names, nicknames or spellings used for the same character. */
	aliases: string[];
	/** Short note: role, relationships, how they speak or address others. */
	note: string;
	/** Set by the user: never changed by the model. */
	locked?: boolean;
}

export type HonorificsPolicy = 'as-source' | 'keep' | 'adapt';

export interface TranslationOptions {
	sourceLanguage: string;
	targetLanguage: string;
	translateSigns: boolean;
	translateSongs: boolean;
	honorifics: HonorificsPolicy;
	/** Pause (ms) that starts a new dialogue scene. */
	sceneGapMs: number;
	batchMin: number;
	batchMax: number;
	/** Parallel batches for independent kinds (signs/songs); dialogue stays sequential. */
	concurrency: number;
	/** Build a character sheet (gender, register) before translating. */
	characterSheet: boolean;
	/** Reading-speed budget for dialogue: characters per second. */
	readingSpeedCps: number;
	/** Characters per subtitle line; a dialogue item has at most two lines. */
	maxLineChars: number;
	/** Shorten dialogue lines over their budget that came out longer than the source. */
	shortenLongLines: boolean;
	/** Tolerance over the budget, in percent, before a line is shortened. */
	shortenThresholdPercent: number;
}

export const DEFAULT_TRANSLATION_OPTIONS: Omit<
	TranslationOptions,
	'sourceLanguage' | 'targetLanguage'
> = {
	translateSigns: true,
	translateSongs: true,
	honorifics: 'as-source',
	sceneGapMs: 20_000,
	batchMin: 10,
	batchMax: 60,
	concurrency: 2,
	characterSheet: true,
	readingSpeedCps: 17,
	maxLineChars: 42,
	shortenLongLines: true,
	shortenThresholdPercent: 15
};

export interface TokenUsage {
	inputTokens: number;
	cachedInputTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	reasoningTokens: number;
}

export function emptyUsage(): TokenUsage {
	return {
		inputTokens: 0,
		cachedInputTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0
	};
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
	return {
		inputTokens: a.inputTokens + b.inputTokens,
		cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		reasoningTokens: a.reasoningTokens + b.reasoningTokens
	};
}

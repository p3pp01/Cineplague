/**
 * Notes for the hearing impaired, removed from a source before translating
 * when the subtitle to write is not an HI one (plan § 7.9).
 *
 * Removed, at the start or the end of a line (never in mid-sentence, never
 * inside formatting tags), as found in the library's English HI files:
 * - brackets: "[door slams]", "[woman] You don't believe me?";
 * - parentheses written as a note: lower case "(wind whooshing)", capitals
 *   "(MUSIC PLAYING)", or a name and a verb "(Ko gasps)", "(Ko exhales sharply)";
 * - who speaks in capitals: "NAZUNA: Hey";
 * - lines with ♪ (song lyrics in HI files), whole.
 *
 * Kept, because the same files use parentheses for them: on-screen text
 * "(Student Council Room)", thoughts and background voices "(How rude)",
 * "(What was that?)", sound effects drawn on screen "(Phew)", glosses
 * "Eigo (English)", numbers "(20)". Lines carrying ASS positioning or
 * karaoke tags are signs and stay as they are.
 *
 * A cue left without text is dropped, so nothing shows on screen for it.
 */

import { assTextOffset, parseSubtitleDocument } from './document.js';
import type { SubtitleDocument, SubtitleUnit, TranslatableFormat } from './types.js';

/** Share of cues with notes above which an unflagged source counts as HI. */
export const HEARING_IMPAIRED_SHARE = 0.03;

export interface HearingImpairedStrip {
	/** The subtitle without the notes, in the source's own format. */
	text: string;
	/** Cues whose text changed. */
	changedCues: number;
	/** Cues dropped because nothing was left. */
	removedCues: number;
}

const SONG_RE = /[\u266a\u266b\u266c]/;
/** Tags, spaces and a dialogue dash that may open a line. */
const LEAD = String.raw`(?:\s|<[^>]*>|\{[^}]*\})*-?(?:\s|<[^>]*>|\{[^}]*\})*`;
/** Tags and spaces that may close a line. */
const TAIL = String.raw`(?:\s|<[^>]*>|\{[^}]*\})*`;
/** A bracket or parenthesis without tags, brackets or line breaks inside. */
const NOTE = String.raw`(\[[^\[\]{}<>\\\n]*\]|\([^(){}<>\\\n]*\))`;
const LEADING_NOTE_RE = new RegExp(`^(${LEAD})${NOTE}\\s*`);
const TRAILING_NOTE_RE = new RegExp(`([.!?…"'’]|^${LEAD})\\s*${NOTE}(${TAIL})$`);
/** "NAZUNA:" or "MAN 2:" at the start of a line. */
const SPEAKER_RE = new RegExp(`^(${LEAD})([A-Z][A-Z0-9'&.-]+(?: [A-Z0-9'&.-]+){0,3}):\\s+`);
/** Tags that make a line a sign, a drawing or karaoke, never an HI note. */
const SIGN_TAG_RE = /\\(?:pos|move|org|i?clip|p[1-9]|kf|ko|k|K)(?![a-z])/;

/** Words of a note, letters only. */
function words(text: string): string[] {
	return text.match(/[\p{L}][\p{L}'’-]*/gu) ?? [];
}

/** Words ending like a verb that are not one: "(This was close)". */
const NOT_VERBS = new Set([
	'was',
	'has',
	'is',
	'his',
	'its',
	'this',
	'us',
	'yes',
	'does',
	'as',
	'less',
	'red',
	'bed',
	'need',
	'thing',
	'nothing',
	'something',
	'everything',
	'king',
	'morning',
	'evening'
]);

const isLower = (w: string) => w === w.toLowerCase() && w !== w.toUpperCase();
const isUpper = (w: string) => w === w.toUpperCase() && w !== w.toLowerCase();

/** Brackets that hold on-screen text or a translator's note: "[Sign: Courtyard]". */
const LABELLED_TEXT_RE = /^\[\s*(?:sign|text|caption|note|t\/?n|tl note)\b/i;

/**
 * Whether a bracket or parenthesis (with its delimiters) is a note. A bracket
 * opening a line always is ("[woman] …"); elsewhere it follows the rules of
 * parentheses, so a gloss such as "Amazing! [Well-endowed]" stays.
 */
function isNote(segment: string, opening = false): boolean {
	const list = words(segment.slice(1, -1));
	if (!list.length) return false;
	if (segment.startsWith('[')) {
		if (LABELLED_TEXT_RE.test(segment)) return false;
		if (opening) return true;
	}
	// A question or an exclamation is a thought or a voice: "(What was that?)".
	if (/[?!]/.test(segment)) return false;
	if (isLower(list[0])) return true;
	// "(MUSIC PLAYING)"; a single word in capitals is often a sign: "(STOP)".
	if (list.length >= 2 && list.every(isUpper)) return true;
	// "(Ko gasps)": a name, then a verb and maybe an adverb, all lower case.
	return (
		list.length >= 2 &&
		list.length <= 4 &&
		list.slice(1).every(isLower) &&
		/(?:s|ing|ed)$/.test(list[1]) &&
		!NOT_VERBS.has(list[1])
	);
}

/** Visible text of a line: without SRT/VTT tags and ASS override blocks. */
function visible(line: string): string {
	return line
		.replace(/<[^>]*>/g, '')
		.replace(/\{[^}]*\}/g, '')
		.trim();
}

/** The line without its leading notes (several: "[woman] (laughs) Hi"). */
function dropLeadingNotes(line: string): string {
	let out = line;
	for (;;) {
		const m = LEADING_NOTE_RE.exec(out);
		if (!m || !isNote(m[2], true)) return out;
		const rest = out.slice(m[0].length);
		// "(blue spring) supposed to be?" continues a sentence: a gloss.
		if (/^\p{Ll}/u.test(visible(rest))) return out;
		out = m[1] + rest;
	}
}

function dropTrailingNote(line: string): string {
	const m = TRAILING_NOTE_RE.exec(line);
	if (!m || !isNote(m[2])) return line;
	return line.slice(0, m.index) + m[1] + m[3];
}

/**
 * The line without "NAZUNA: ". A title card in capitals ("NEXT TIME: ALLY OF
 * JUSTICE") keeps its label: the rest of the line must be written normally.
 */
function dropSpeaker(line: string): string {
	const m = SPEAKER_RE.exec(line);
	if (!m) return line;
	const rest = line.slice(m[0].length);
	if (!/\p{Ll}/u.test(visible(rest))) return line;
	return m[1] + rest;
}

/**
 * A line opening with a note: "[woman] …", "(laughs) …", "NAZUNA: …". Used to
 * tell an unflagged HI file; a bracket in mid-sentence is often the
 * translator's own text ("You want my [CENSORED]?") and does not count.
 */
function opensWithNote(line: string): boolean {
	if (SIGN_TAG_RE.test(line)) return false;
	return dropLeadingNotes(line) !== line || dropSpeaker(line) !== line;
}

/** One line without its notes; null when nothing worth showing is left. */
function stripLine(line: string): string | null {
	if (SIGN_TAG_RE.test(line)) return line;
	if (SONG_RE.test(visible(line))) return null;
	let out = dropLeadingNotes(line);
	out = dropSpeaker(out);
	out = dropTrailingNote(out);
	// A line without notes stays exactly as it was.
	if (out === line) return line;
	out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+$/, '');
	const shown = visible(out);
	if (!shown || /^[-–—\s.,:;!?]*$/.test(shown)) return null;
	return out;
}

/**
 * A cue's text without notes (lines split on `\n` for SRT/VTT, `\N` for
 * ASS); null when nothing is left.
 */
export function stripHearingImpairedCue(
	rawText: string,
	format: TranslatableFormat
): string | null {
	const ass = format === 'ass' || format === 'ssa';
	if (SIGN_TAG_RE.test(rawText)) return rawText;
	const separator = ass ? /\\N/ : /\n/;
	const join = ass ? '\\N' : '\n';
	const lines = rawText.split(separator);
	const kept = lines.map(stripLine).filter((l): l is string => l !== null);
	if (!kept.length) return null;
	// "- (gasps)\n- What?" leaves one speaker: no dash.
	const dashed = (l: string) => /^-\s*/.test(visible(l));
	if (kept.length === 1 && lines.filter(dashed).length >= 2 && dashed(kept[0])) {
		kept[0] = kept[0].replace(/^((?:\s|<[^>]*>|\{[^}]*\})*)-\s*/, '$1');
	}
	return kept.join(join);
}

/**
 * The source for a subtitle that is not HI: without its notes when it is
 * flagged HI or carries notes in more than 3% of its cues; null when it
 * keeps its text.
 */
export function withoutHearingImpairedNotes(
	text: string,
	format: TranslatableFormat,
	flaggedHi: boolean
): HearingImpairedStrip | null {
	if (!flaggedHi) {
		const share = hearingImpairedShare(parseSubtitleDocument(text, format));
		if (share < HEARING_IMPAIRED_SHARE) return null;
	}
	return stripHearingImpaired(text, format);
}

/** Share of the cues opening a line with a note (♪ alone does not count). */
export function hearingImpairedShare(doc: SubtitleDocument): number {
	const cues = doc.units.filter((u) => u.lineCount > 0 && u.rawText.trim());
	if (!cues.length) return 0;
	const ass = doc.format === 'ass' || doc.format === 'ssa';
	const noted = cues.filter((u) => {
		return u.rawText.split(ass ? /\\N/ : /\n/).some(opensWithNote);
	});
	return noted.length / cues.length;
}

/**
 * The subtitle without its notes. Dropped SRT cues are renumbered; dropped
 * ASS events lose their line. Returns null when there was nothing to remove.
 */
export function stripHearingImpaired(
	text: string,
	format: TranslatableFormat
): HearingImpairedStrip | null {
	const doc = parseSubtitleDocument(text, format);
	const ass = format === 'ass' || format === 'ssa';
	const changes = new Map<SubtitleUnit, string | null>();
	for (const unit of doc.units) {
		if (unit.lineCount === 0 || !unit.rawText.trim()) continue;
		const stripped = stripHearingImpairedCue(unit.rawText, format);
		if (stripped !== unit.rawText) changes.set(unit, stripped);
	}
	if (!changes.size) return null;

	const lines = [...doc.lines];
	const drop = new Set<number>();
	for (const [unit, stripped] of changes) {
		if (ass) {
			const line = lines[unit.lineIndex];
			const offset = assTextOffset(line, doc.assFieldsBeforeText ?? 9);
			if (offset < 0) continue;
			if (stripped === null) drop.add(unit.lineIndex);
			else lines[unit.lineIndex] = line.slice(0, offset) + stripped;
			continue;
		}
		const textStart = unit.lineIndex;
		const textEnd = unit.lineIndex + unit.lineCount;
		if (stripped === null) {
			// Number (SRT), timing, text and the blank line after the cue.
			let from = textStart - 1;
			if (format === 'srt' && from > 0 && /^\s*\d+\s*$/.test(lines[from - 1])) from--;
			let to = textEnd;
			if (to < lines.length && lines[to].trim() === '') to++;
			// The last cue has no blank line after it: drop the one before.
			else if (from > 0 && lines[from - 1].trim() === '') from--;
			for (let i = from; i < to; i++) drop.add(i);
		} else {
			// Lines are only ever removed from a cue, never added.
			const newLines = stripped.split('\n');
			for (let i = textStart; i < textEnd; i++) {
				const k = i - textStart;
				if (k < newLines.length) lines[i] = newLines[k];
				else drop.add(i);
			}
		}
	}

	let out = lines.filter((_, i) => !drop.has(i));
	if (format === 'srt') {
		let n = 0;
		const timing = /-->/;
		out = out.map((line, i) =>
			/^\s*\d+\s*$/.test(line) && i + 1 < out.length && timing.test(out[i + 1]) ? String(++n) : line
		);
	}
	const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
	const body = out.join(doc.eol);
	let removedCues = 0;
	for (const stripped of changes.values()) if (stripped === null) removedCues++;
	return {
		text: bom + (doc.trailingEol ? body + doc.eol : body),
		changedCues: changes.size - removedCues,
		removedCues
	};
}

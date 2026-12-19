/**
 * Deterministic line breaking for translated dialogue.
 *
 * Italian subtitle norms: at most 2 lines of 42 characters (configurable), the break at a
 * natural pause (after punctuation, before a conjunction), the lower line
 * the longer one. Works on token-bearing text and never breaks inside a token.
 */

import { stripTokens } from './markup.js';

export const MAX_LINE_CHARS = 42;

const CONJUNCTIONS = new Set([
	'e',
	'ed',
	'ma',
	'che',
	'perché',
	'quando',
	'se',
	'o',
	'oppure',
	'però',
	'mentre',
	'come',
	'dove',
	'anche',
	'quindi',
	'poi',
	'and',
	'but',
	'or',
	'because',
	'when',
	'if'
]);

/** Words that should not end the top line (articles, prepositions, clitics). */
const NO_BREAK_AFTER = new Set(
	(
		'il lo la i gli le l un uno una un di a da in con su per tra fra del dello della dei degli delle ' +
		'al allo alla ai agli alle dal dallo dalla dai dagli dalle nel nello nella nei negli nelle sul ' +
		'sullo sulla sui sugli sulle mi ti si ci vi ne non the a an of to in on at for with my your his her'
	).split(' ')
);

/** Visible length of text up to `index` (tokens excluded). */
function visibleLength(text: string): number {
	return stripTokens(text).length;
}

/**
 * Index of the space where the line should break, or -1 when no break is
 * needed (or possible).
 */
export function chooseBreak(text: string, force = false, maxLine = MAX_LINE_CHARS): number {
	const total = visibleLength(text);
	if (!force && total <= maxLine) return -1;
	let best = -1;
	let bestScore = Infinity;
	let inToken = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === '⟦') inToken = true;
		if (ch === '⟧') inToken = false;
		if (inToken || ch !== ' ') continue;
		const top = visibleLength(text.slice(0, i));
		const bottom = total - top - 1;
		if (top === 0 || bottom === 0) continue;
		// Balance matters, but less than a natural pause.
		let score = Math.abs(bottom - top) / 2;
		if (top > bottom) score += 4; // bottom-heavy
		if (top > maxLine || bottom > maxLine) score += 100;
		const before = stripTokens(text.slice(0, i));
		const nextWord =
			stripTokens(text.slice(i + 1))
				.split(' ')[0]
				?.toLowerCase() ?? '';
		if (/[,.;:!?…]$/.test(before)) score -= 12;
		else if (CONJUNCTIONS.has(nextWord)) score -= 6;
		if (before.split(' ').length === 1) score += 10; // a lone word on top
		const lastWord = before.split(' ').pop()?.toLowerCase().replace(/['’]$/, '') ?? '';
		if (NO_BREAK_AFTER.has(lastWord)) score += 8;
		if (score < bestScore) {
			bestScore = score;
			best = i;
		}
	}
	return best;
}

/** Insert one line break (`separator`) where `chooseBreak` says. */
export function wrapDialogue(
	text: string,
	separator: string,
	force = false,
	maxLine = MAX_LINE_CHARS
): string {
	const at = chooseBreak(text, force, maxLine);
	if (at < 0) return text;
	return text.slice(0, at) + separator + text.slice(at + 1);
}

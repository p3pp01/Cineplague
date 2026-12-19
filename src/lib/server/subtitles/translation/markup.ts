/**
 * Formatting <-> placeholder tokens.
 *
 * The model never sees raw markup. Leading override blocks (position,
 * alignment, colour of the whole line) are kept aside entirely; inline
 * formatting becomes numbered tokens `⟦1⟧`, `⟦2⟧`… that must come back exactly
 * once each. Line breaks inside dialogue are flattened (the line is re-wrapped
 * after translation); everywhere else they are tokens too.
 */

import type { EncodedText, TranslatableFormat, UnitRole } from './types.js';

const TOKEN_RE = /⟦(\d+)⟧/g;
const LEADING_BLOCKS_RE = /^(?:\{[^}]*\})+/;
/** Inline markup for ASS: override blocks, hard/soft breaks, hard spaces. */
const ASS_INLINE_RE = /\{[^}]*\}|\\[Nnh]/g;
/** Inline markup for SRT/VTT: html-ish tags, ASS-style blocks, voice/class tags, newlines. */
const CUE_INLINE_RE = /<\/?[a-zA-Z][^>]*>|\{[^}]*\}|\n/g;
const DASH_LINE_RE = /^\s*[-–—]/;

function isAss(format: TranslatableFormat): boolean {
	return format === 'ass' || format === 'ssa';
}

/** Text with tokens and markup removed, whitespace collapsed. */
export function stripTokens(text: string): string {
	return text.replace(TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
}

export function encodeUnitText(
	rawText: string,
	role: UnitRole,
	format: TranslatableFormat
): EncodedText {
	const leading = LEADING_BLOCKS_RE.exec(rawText);
	const prefix = leading ? leading[0] : '';
	const body = rawText.slice(prefix.length);

	// Dialogue with one speaker per line ("- Hi\n- Hello") keeps its breaks.
	const cueLines = isAss(format) ? body.split(/\\N/) : body.split('\n');
	const dashDialogue = cueLines.length > 1 && cueLines.every((l) => DASH_LINE_RE.test(l));
	const flattenBreaks = role === 'dialogue' && !dashDialogue;

	const tokens = new Map<number, string>();
	let hadBreak = false;
	const re = isAss(format) ? ASS_INLINE_RE : CUE_INLINE_RE;
	let text = body.replace(re, (markup) => {
		const isBreak = markup === '\\N' || markup === '\\n' || markup === '\n';
		if (isBreak && flattenBreaks) {
			hadBreak = true;
			return ' ';
		}
		const n = tokens.size + 1;
		tokens.set(n, markup);
		return `⟦${n}⟧`;
	});
	text = text.replace(/ {2,}/g, ' ');
	if (flattenBreaks) text = text.trim();

	return { prefix, text, tokens, plain: stripTokens(text), hadBreak };
}

/** Token numbers appearing in a text, in order (duplicates kept). */
export function tokenNumbers(text: string): number[] {
	return [...text.matchAll(TOKEN_RE)].map((m) => Number(m[1]));
}

export interface TokenCheck {
	ok: boolean;
	missing: number[];
	extra: number[];
	duplicated: number[];
}

export function checkTokens(encoded: EncodedText, translated: string): TokenCheck {
	const seen = new Map<number, number>();
	for (const n of tokenNumbers(translated)) seen.set(n, (seen.get(n) ?? 0) + 1);
	const missing = [...encoded.tokens.keys()].filter((n) => !seen.has(n));
	const extra = [...seen.keys()].filter((n) => !encoded.tokens.has(n));
	const duplicated = [...seen.entries()].filter(([, c]) => c > 1).map(([n]) => n);
	return {
		ok: missing.length === 0 && extra.length === 0 && duplicated.length === 0,
		missing,
		extra,
		duplicated
	};
}

/**
 * Repair what can be repaired without the model: tokens that sat at the very
 * start or end of the source (a line fully in italics, a trailing reset) are
 * put back at the start or end. Extra/duplicated tokens are dropped. Returns
 * null when a token from the middle of the line is missing.
 */
export function repairTokens(encoded: EncodedText, translated: string): string | null {
	let text = translated;
	const check = checkTokens(encoded, text);
	if (check.ok) return text;

	// Drop unknown tokens and keep only the first occurrence of duplicated ones.
	const kept = new Set<number>();
	text = text.replace(TOKEN_RE, (all, num: string) => {
		const n = Number(num);
		if (!encoded.tokens.has(n) || kept.has(n)) return '';
		kept.add(n);
		return all;
	});

	const source = encoded.text;
	const leadingTokens: number[] = [];
	const trailingTokens: number[] = [];
	const lead = /^(?:\s*⟦\d+⟧)+/.exec(source);
	if (lead) leadingTokens.push(...tokenNumbers(lead[0]));
	const trail = /(?:⟦\d+⟧\s*)+$/.exec(source);
	if (trail) trailingTokens.push(...tokenNumbers(trail[0]));

	const missing = new Set([...encoded.tokens.keys()].filter((n) => !kept.has(n)));
	const missingLead = leadingTokens.filter((n) => missing.has(n));
	const missingTrail = trailingTokens.filter((n) => missing.has(n) && !missingLead.includes(n));
	if (missingLead.length + missingTrail.length < missing.size) return null;
	const token = (n: number) => `⟦${n}⟧`;
	text = missingLead.map(token).join('') + text + missingTrail.map(token).join('');
	return text.replace(/ {2,}/g, ' ');
}

/** Turn a translated, token-bearing text back into the file's markup. */
export function decodeUnitText(encoded: EncodedText, translated: string): string {
	const body = translated.replace(TOKEN_RE, (_all, num: string) => {
		return encoded.tokens.get(Number(num)) ?? '';
	});
	return encoded.prefix + body;
}

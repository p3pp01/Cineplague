/**
 * Shortening pass. A dialogue line that came out longer than its reading-speed
 * budget (beyond a tolerance) and longer than its own source gets one more
 * request for a shorter version. The target is the budget, or the source's
 * length when the source itself is over the budget: the pass never asks for a
 * line shorter than what the viewer of the source reads. A shorter version
 * replaces the first one only when it passes the line checks and is shorter.
 */

import { stripTokens } from './markup.js';
import { languageName, maxCharsFor, type LineLimits } from './prompt.js';
import type { TranslationGroup } from './types.js';
import { checkBatch } from './validate.js';

/** Lines per shortening request. */
export const SHORTEN_BATCH = 40;

export interface LongLine {
	group: TranslationGroup;
	/** Current translation (placeholders in). */
	text: string;
	/** Visible length of the current translation. */
	length: number;
	/** Reading-speed budget of the cue. */
	budget: number;
	/** Length asked for: the budget, or the source's length if that is longer. */
	target: number;
}

export const SHORTEN_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['translations'],
	properties: {
		translations: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'text'],
				properties: { id: { type: 'string' }, text: { type: 'string' } }
			}
		}
	}
} as const;

/**
 * The most visible characters a dialogue line may have before it counts as
 * too long: its reading-speed budget plus the tolerance, or its source's
 * length when that is longer (a line is never asked to be shorter than what
 * the viewer of the source reads).
 */
export function lengthLimitFor(
	group: TranslationGroup,
	limits: LineLimits,
	thresholdPercent: number
): number {
	const budget = maxCharsFor(group.endMs - group.startMs, limits);
	const sourceLength = stripTokens(group.encoded.text).length;
	return Math.max(Math.floor(budget * (1 + thresholdPercent / 100)), sourceLength);
}

/** Dialogue lines to shorten, in document order. */
export function findLongLines(
	groups: TranslationGroup[],
	translated: ReadonlyMap<string, string>,
	limits: LineLimits,
	thresholdPercent: number
): LongLine[] {
	const lines: LongLine[] = [];
	for (const group of groups) {
		if (group.role !== 'dialogue') continue;
		const text = translated.get(group.id);
		if (text === undefined) continue;
		const length = stripTokens(text).length;
		const sourceLength = stripTokens(group.encoded.text).length;
		const budget = maxCharsFor(group.endMs - group.startMs, limits);
		if (length <= lengthLimitFor(group, limits, thresholdPercent)) continue;
		lines.push({ group, text, length, budget, target: Math.max(budget, sourceLength) });
	}
	return lines;
}

export function buildShortenPrompt(lines: LongLine[], targetLanguage: string): string {
	const items = lines.map((l) => {
		const item: Record<string, unknown> = {
			id: l.group.id,
			source: l.group.encoded.text,
			current: l.text,
			maxChars: l.target
		};
		if (l.group.speaker) item.speaker = l.group.speaker;
		return item;
	});
	return `New task: these subtitle lines, already translated into ${languageName(targetLanguage)}, are too long to be read in the time they stay on screen. Rewrite each "current" translation in at most "maxChars" characters (spaces included), in ${languageName(targetLanguage)}.
- Keep the meaning of the source, the tone, who speaks to whom, gender agreement, names and glossary terms.
- Cut filler, repetitions and wordy phrasing first, and prefer shorter words and constructions; never drop information the line needs.
- Keep every placeholder (⟦1⟧, ⟦2⟧…) exactly once, the same numbers, and the leading dashes of lines with two speakers.
- If a line cannot get shorter without losing meaning, return it unchanged.
Return "translations" with one entry per id, with the same id, and nothing else.

Lines:
${JSON.stringify(items, null, 0)}`;
}

/**
 * Apply an answer to a shortening request: every accepted shorter text
 * replaces the current one in `translated`. Returns how many lines changed.
 */
export function applyShortened(
	lines: LongLine[],
	data: unknown,
	translated: Map<string, string>,
	requireItalian: boolean
): number {
	const answer = data as { translations?: unknown } | null;
	if (!answer || !Array.isArray(answer.translations)) return 0;
	const translations = answer.translations.filter(
		(t): t is { id: string; text: string } =>
			!!t && typeof t === 'object' && typeof t.id === 'string' && typeof t.text === 'string'
	);
	const check = checkBatch(
		lines.map((l) => l.group),
		translations,
		requireItalian
	);
	if (check.batchError) return 0;
	let changed = 0;
	for (const line of lines) {
		const text = check.accepted.get(line.group.id);
		if (text === undefined || stripTokens(text).length >= line.length) continue;
		translated.set(line.group.id, text);
		changed++;
	}
	return changed;
}

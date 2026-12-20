/**
 * Review pass (plan § 7.10). A second, stronger model reads again only the
 * batches the first pass flagged: batches that needed the repair ladder
 * (retry, split, refusal, a changed number accepted at the end) and batches
 * whose answer proposed another rendering for a glossary term. It returns
 * corrections by id; a correction replaces the current translation only when
 * it passes the same line checks, actually changes the text and does not push
 * a line past its reading-speed budget; a correction made for length is
 * dropped when the line was not too long. The text before the review is kept,
 * so the corrections can be undone.
 */

import { stripTokens } from './markup.js';
import { languageName, maxCharsFor, type LineLimits } from './prompt.js';
import { lengthLimitFor } from './shorten.js';
import type { GlossaryEntry, TranslationBatch, TranslationGroup } from './types.js';
import { checkBatch } from './validate.js';

/** Why a batch goes to review. */
export type ReviewReason = 'repaired' | 'glossary';

export const REVIEW_CATEGORIES = [
	'accuracy',
	'fluency',
	'terminology',
	'register',
	'length'
] as const;
export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];

/** The model proposed another rendering for a term the glossary already has. */
export interface GlossaryConflict {
	source: string;
	/** Rendering in the glossary: it wins. */
	expected: string;
	/** Rendering the translator proposed. */
	proposed: string;
}

export interface FlaggedBatch {
	batch: TranslationBatch;
	reasons: ReviewReason[];
	conflicts: GlossaryConflict[];
}

/** One accepted correction, on a translation group. */
export interface ReviewCorrection {
	groupId: string;
	/** Translation before the review (placeholders in). */
	before: string;
	/** Corrected translation (placeholders in). */
	after: string;
	category: ReviewCategory;
	note: string;
}

export const REVIEW_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['corrections'],
	properties: {
		corrections: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'text', 'category', 'note'],
				properties: {
					id: { type: 'string' },
					text: { type: 'string' },
					category: { type: 'string', enum: [...REVIEW_CATEGORIES] },
					note: { type: 'string' }
				}
			}
		}
	}
} as const;

/**
 * Batches to review, in document order: each batch of the first pass with at
 * least one group that needed repair or met a glossary conflict.
 */
export function findFlaggedBatches(
	batches: TranslationBatch[],
	repaired: ReadonlySet<string>,
	conflicts: ReadonlyMap<string, GlossaryConflict[]>
): FlaggedBatch[] {
	const flagged: FlaggedBatch[] = [];
	for (const batch of batches) {
		const reasons: ReviewReason[] = [];
		if (batch.groups.some((g) => repaired.has(g.id))) reasons.push('repaired');
		const found = new Map<string, GlossaryConflict>();
		for (const g of batch.groups) {
			for (const c of conflicts.get(g.id) ?? []) found.set(c.source.toLowerCase(), c);
		}
		if (found.size) reasons.push('glossary');
		if (reasons.length) flagged.push({ batch, reasons, conflicts: [...found.values()] });
	}
	return flagged;
}

/**
 * Terms of an answer that contradict the glossary: same source, another
 * target. Case and surrounding spaces are ignored.
 */
export function glossaryConflicts(
	glossary: readonly GlossaryEntry[],
	proposed: readonly GlossaryEntry[]
): GlossaryConflict[] {
	if (!glossary.length || !proposed.length) return [];
	const known = new Map(glossary.map((g) => [g.source.trim().toLowerCase(), g]));
	const out: GlossaryConflict[] = [];
	for (const term of proposed) {
		const entry = known.get(term.source.trim().toLowerCase());
		if (!entry) continue;
		const target = term.target.trim();
		if (!target || target.toLowerCase() === entry.target.trim().toLowerCase()) continue;
		out.push({ source: entry.source, expected: entry.target, proposed: target });
	}
	return out;
}

export interface ReviewPromptInput {
	flagged: FlaggedBatch;
	translated: ReadonlyMap<string, string>;
	targetLanguage: string;
	limits: LineLimits;
	/** Tolerance over the reading-speed budget, as for the shortening pass. */
	thresholdPercent: number;
	previous: Array<{ source: string; target: string }>;
	following: string[];
}

export function buildReviewPrompt(input: ReviewPromptInput): string {
	const { flagged } = input;
	const language = languageName(input.targetLanguage);
	const items = flagged.batch.groups.flatMap((g) => {
		const translation = input.translated.get(g.id);
		if (translation === undefined) return [];
		const item: Record<string, unknown> = {
			id: g.id,
			role: g.role,
			source: g.encoded.text,
			translation
		};
		if (g.speaker) item.speaker = g.speaker;
		if (g.role === 'dialogue') {
			item.maxChars = lengthLimitFor(g, input.limits, input.thresholdPercent);
		}
		return [item];
	});
	const parts: string[] = [
		`New task: review these subtitle lines, already translated into ${language} by another model. Check each translation against its source with this grid:
- accuracy: meaning kept, nothing added or left out, numbers and names right;
- fluency: natural ${language}, as a professional subtitler would write it;
- terminology: names and terms as in the glossary and as established in this episode;
- register: who speaks to whom (informal or formal address), grammatical gender of speakers and addressees, as in the character sheet;
- length: "maxChars", where given, is the most characters a line may have before it is too long to read. Only a line over it has a length problem; a line within it is not shortened.
Correct only what is wrong or clearly worse than it should be; a translation that is acceptable stays as it is. Never rewrite a line only to make it shorter or tighter, and never drop information to save characters: names, titles, credits and on-screen text keep everything their source says. Keep every placeholder (⟦1⟧, ⟦2⟧…) exactly once with the same numbers, and the leading dashes of lines with two speakers.
Return "corrections" with one entry per line you change: its id, the full corrected text, the category of the main problem and a short note in ${language} on what was wrong. Return an empty list when nothing needs changing.`
	];
	if (flagged.conflicts.length) {
		parts.push(
			`The translator proposed renderings that contradict the glossary; the glossary is right, so fix any line that uses the other rendering:\n${flagged.conflicts
				.map((c) => `- ${c.source}: glossary "${c.expected}", proposed "${c.proposed}"`)
				.join('\n')}`
		);
	}
	if (input.previous.length) {
		parts.push(
			`Previous lines (context, read-only):\n${input.previous
				.map((p) => `${p.source}\n→ ${p.target}`)
				.join('\n')}`
		);
	}
	parts.push(`Lines to review:\n${JSON.stringify(items, null, 0)}`);
	if (input.following.length) {
		parts.push(`Following lines (context, read-only):\n${input.following.join('\n')}`);
	}
	return parts.join('\n\n');
}

/**
 * Apply a review answer: every accepted correction replaces the current
 * translation in `translated`. Returns the corrections applied.
 */
export function applyReview(
	groups: TranslationGroup[],
	data: unknown,
	translated: Map<string, string>,
	requireItalian: boolean,
	limits: LineLimits,
	thresholdPercent: number
): ReviewCorrection[] {
	const answer = data as { corrections?: unknown } | null;
	if (!answer || !Array.isArray(answer.corrections)) return [];
	const byId = new Map(groups.map((g) => [g.id, g]));
	const seen = new Set<string>();
	const proposals: Array<{ id: string; text: string; category: ReviewCategory; note: string }> = [];
	for (const c of answer.corrections) {
		if (!c || typeof c !== 'object') continue;
		const { id, text, category, note } = c as Record<string, unknown>;
		if (typeof id !== 'string' || typeof text !== 'string') continue;
		// Unknown or repeated ids are dropped: a review never shifts lines.
		if (!byId.has(id) || seen.has(id) || !translated.has(id)) continue;
		seen.add(id);
		proposals.push({
			id,
			text,
			category: REVIEW_CATEGORIES.includes(category as ReviewCategory)
				? (category as ReviewCategory)
				: 'accuracy',
			note: typeof note === 'string' ? note.trim().slice(0, 300) : ''
		});
	}
	if (!proposals.length) return [];

	const proposedGroups = proposals.map((p) => byId.get(p.id)!);
	const check = checkBatch(
		proposedGroups,
		proposals.map((p) => ({ id: p.id, text: p.text })),
		requireItalian
	);
	if (check.batchError) return [];

	const applied: ReviewCorrection[] = [];
	for (const p of proposals) {
		const text = check.accepted.get(p.id);
		const before = translated.get(p.id);
		if (text === undefined || before === undefined) continue;
		if (stripTokens(text).trim() === stripTokens(before).trim()) continue;
		const group = byId.get(p.id)!;
		// A line that was not too long has no length problem to correct.
		if (
			p.category === 'length' &&
			group.role === 'dialogue' &&
			stripTokens(before).length <= lengthLimitFor(group, limits, thresholdPercent)
		) {
			continue;
		}
		if (group.role === 'dialogue') {
			// A correction may not make a line too long to read when the
			// current one is not.
			const budget = maxCharsFor(group.endMs - group.startMs, limits);
			const length = stripTokens(text).length;
			if (length > budget * (1 + thresholdPercent / 100) && length > stripTokens(before).length) {
				continue;
			}
		}
		translated.set(p.id, text);
		applied.push({ groupId: p.id, before, after: text, category: p.category, note: p.note });
	}
	return applied;
}

/**
 * Cost estimate before a job starts (plan § 11.1).
 *
 * The unique text to translate is counted exactly (same parsing, roles and
 * deduplication as the pipeline). Tokens per source character come from the
 * phase 0 measurements (December 2026, 3–14 runs per model): input was
 * 1.5–3.0 tokens per character with the context lines and the character pass
 * included; output 0.5–1.1 for Anthropic and OpenAI models, up to 2.3 for
 * Gemini models, whose billed output includes their thinking. The factors
 * below sit at the top of those ranges, so the estimate errs high.
 */

import type { BackendKind } from './backends/types.js';
import { classifyDocument } from './classify.js';
import { parseSubtitleDocument } from './document.js';
import { costOf, type ModelPrice } from './pricing.js';
import { buildGroups } from './segment.js';
import type { TranslatableFormat, TranslationOptions, UnitRole } from './types.js';

const INPUT_TOKENS_PER_CHAR = 3;
const OUTPUT_TOKENS_PER_CHAR: Record<BackendKind, number> = {
	anthropic: 1.1,
	openai: 1.1,
	google: 2.4,
	openai_compatible: 1.5
};

/**
 * The review reads again only the flagged batches: in the first jobs 1–3
 * batches out of ~11 needed a repair, so a third of the text is a generous
 * guess. Each line goes in with its source and translation, and only the
 * corrections come out (plus the reviewer's reasoning).
 */
const REVIEW_SHARE = 0.3;
const REVIEW_INPUT_TOKENS_PER_CHAR = 4;
const REVIEW_OUTPUT_TOKENS_PER_CHAR = 0.6;

export interface TranslationEstimate {
	units: number;
	/** Distinct texts sent to the model, after deduplication. */
	groups: number;
	characters: number;
	inputTokens: number;
	outputTokens: number;
	/**
	 * Translator plus reviewer. Null when either model has no known price:
	 * `translationCostUsd` and `reviewCostUsd` then say which part is known.
	 */
	costUsd: number | null;
	/** The translating model alone; null when it has no known price. */
	translationCostUsd: number | null;
	/** The review alone; null without a reviewer or with an unknown price. */
	reviewCostUsd: number | null;
	/** Whether a reviewer is set, so a null `reviewCostUsd` can mean "no price". */
	hasReviewer: boolean;
}

/**
 * What a budget can rely on: the full estimate, or else the part with a known
 * price, which is a lower bound. Null when no part has a price.
 */
export function knownCostUsd(
	estimate: Pick<TranslationEstimate, 'costUsd' | 'translationCostUsd' | 'reviewCostUsd'>
): number | null {
	if (estimate.costUsd !== null) return estimate.costUsd;
	if (estimate.translationCostUsd === null && estimate.reviewCostUsd === null) return null;
	return (estimate.translationCostUsd ?? 0) + (estimate.reviewCostUsd ?? 0);
}

export function estimateTranslation(input: {
	text: string;
	format: TranslatableFormat;
	options: Pick<TranslationOptions, 'translateSigns' | 'translateSongs'>;
	model: string;
	kind: BackendKind;
	price?: ModelPrice | null;
	/** Backend reviewing the flagged batches, when the review is on. */
	reviewer?: { model: string; price?: ModelPrice | null } | null;
}): TranslationEstimate {
	const doc = parseSubtitleDocument(input.text, input.format);
	classifyDocument(doc);
	const roles = new Set<UnitRole>(['dialogue']);
	if (input.options.translateSigns) roles.add('sign');
	if (input.options.translateSongs) roles.add('song');
	const groups = buildGroups(doc, roles);
	const characters = groups.reduce((sum, g) => sum + g.encoded.text.length, 0);
	const inputTokens = Math.ceil(characters * INPUT_TOKENS_PER_CHAR);
	const outputTokens = Math.ceil(characters * OUTPUT_TOKENS_PER_CHAR[input.kind]);
	const translationCostUsd = costOf(
		input.model,
		{ inputTokens, outputTokens, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
		input.price ?? undefined
	);
	let reviewCostUsd: number | null = null;
	if (input.reviewer) {
		const reviewed = characters * REVIEW_SHARE;
		reviewCostUsd = costOf(
			input.reviewer.model,
			{
				inputTokens: Math.ceil(reviewed * REVIEW_INPUT_TOKENS_PER_CHAR),
				outputTokens: Math.ceil(reviewed * REVIEW_OUTPUT_TOKENS_PER_CHAR),
				cachedInputTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: 0
			},
			input.reviewer.price ?? undefined
		);
	}
	return {
		units: doc.units.length,
		groups: groups.length,
		characters,
		inputTokens,
		outputTokens,
		costUsd:
			translationCostUsd === null || (input.reviewer && reviewCostUsd === null)
				? null
				: translationCostUsd + (reviewCostUsd ?? 0),
		translationCostUsd,
		reviewCostUsd,
		hasReviewer: Boolean(input.reviewer)
	};
}

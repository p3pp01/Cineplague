/**
 * Request schema and helpers of the /api/subtitles/translation/compare routes.
 */

import { z } from 'zod';
import { COMPARISON_LIMITS } from '#lib/shared/subtitle-translation-compare.js';
import { ComparisonInputError } from './setup.js';

const modelSchema = z.object({
	backendId: z.string().min(1),
	model: z.string().trim().max(200).optional(),
	effort: z.enum(['minimal', 'low', 'medium', 'high']).nullable().optional()
});

export const comparisonInputSchema = z.object({
	targetLanguage: z.string().trim().min(2).max(20),
	titles: z
		.array(
			z.object({
				movieId: z.string().min(1).nullable().optional(),
				episodeId: z.string().min(1).nullable().optional(),
				sourceSubtitleId: z.string().min(1),
				referenceSubtitleId: z.string().min(1).nullable().optional()
			})
		)
		.min(COMPARISON_LIMITS.minTitles)
		.max(COMPARISON_LIMITS.maxTitles),
	contestants: z
		.array(modelSchema)
		.min(COMPARISON_LIMITS.minContestants)
		.max(COMPARISON_LIMITS.maxContestants),
	judges: z.array(modelSchema).min(1).max(COMPARISON_LIMITS.maxJudges),
	dialogueLines: z.number().int().min(0).max(COMPARISON_LIMITS.maxDialogueLines).optional(),
	signLines: z.number().int().min(0).max(COMPARISON_LIMITS.maxSignLines).optional()
});

/** A ComparisonInputError becomes a 400 with its message; anything else is rethrown. */
export function inputErrorResponse(error: unknown): Response {
	if (error instanceof ComparisonInputError) {
		return Response.json({ error: error.message }, { status: 400 });
	}
	throw error;
}

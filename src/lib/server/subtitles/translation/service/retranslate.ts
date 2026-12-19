/**
 * "Retranslate": translate again a requirement that only an AI subtitle
 * covers, replacing that subtitle. A subtitle that did not come from AI is
 * never replaced, so a requirement it covers is never retranslated.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { matchesRequirement } from '../../requirement-matcher.js';

export interface RequirementCoverage {
	/** Subtitle files from AI translation that satisfy the requirement. */
	aiSubtitleIds: string[];
	/** True when a subtitle file not from AI satisfies it too. */
	hasOther: boolean;
}

type CoverageRow = Pick<
	typeof subtitles.$inferSelect,
	'id' | 'language' | 'isForced' | 'isHearingImpaired' | 'format' | 'origin'
>;

/** Split the rows that satisfy `requirement` by whether they came from AI. */
export function coverageOf(
	rows: readonly CoverageRow[],
	requirement: SubtitleRequirement
): RequirementCoverage {
	const coverage: RequirementCoverage = { aiSubtitleIds: [], hasOther: false };
	for (const row of rows) {
		if ((row.format ?? '').trim().toLowerCase() === 'embedded') continue;
		if (!matchesRequirement(row, requirement)) continue;
		if (row.origin === 'ai_translation') coverage.aiSubtitleIds.push(row.id);
		else coverage.hasOther = true;
	}
	return coverage;
}

/** Which subtitle files of a movie or episode satisfy `requirement`. */
export function requirementCoverage(
	owner: { movieId?: string | null; episodeId?: string | null },
	requirement: SubtitleRequirement
): RequirementCoverage {
	const rows = db
		.select({
			id: subtitles.id,
			language: subtitles.language,
			isForced: subtitles.isForced,
			isHearingImpaired: subtitles.isHearingImpaired,
			format: subtitles.format,
			origin: subtitles.origin
		})
		.from(subtitles)
		.where(
			owner.movieId
				? eq(subtitles.movieId, owner.movieId)
				: eq(subtitles.episodeId, owner.episodeId!)
		)
		.all();
	return coverageOf(rows, requirement);
}

/** True when only AI subtitles cover the requirement, so it can be retranslated. */
export function onlyAiCovers(coverage: RequirementCoverage): boolean {
	return coverage.aiSubtitleIds.length > 0 && !coverage.hasOther;
}

/**
 * What a "Translate with AI" request would do, and the enqueueing itself.
 *
 * For each movie or episode: the missing requirements, the best source for
 * each, the cost estimate, or why it cannot be translated. The same plan
 * feeds the confirmation dialog (estimate before start, § 5.2), the queue and
 * the automatic task.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { languageProfiles } from '#lib/server/db/schema.js';
import { requirementKey, type SubtitleRequirement } from '#lib/shared/language-profile.js';
import { getLanguageProfileService } from '../../services/LanguageProfileService.js';
import type { BackendKind } from '../backends/types.js';
import { estimateTranslation, type TranslationEstimate } from '../estimate.js';
import { activeBackends, priceFor, reviewerEstimate, reviewerRow } from './backends-store.js';
import { subtitleTranslationJobService, type EnqueueTranslationJobResult } from './jobs.js';
import { getTranslationSettings, translationOptionsFor } from './settings.js';
import {
	hasImageOnlySource,
	listSourceCandidates,
	loadSource,
	type LoadedTranslationSource,
	type TranslationSourceCandidate
} from './source.js';
import { loadTitleContext } from './title-context.js';
import { onlyAiCovers, requirementCoverage } from './retranslate.js';

export type TranslationOwner = { movieId: string } | { episodeId: string };

export type TranslationSkipReason =
	| 'no_backend'
	| 'not_allowed'
	| 'forced'
	| 'no_source'
	/** The only subtitles in another language are image tracks inside the video (no OCR). */
	| 'image_only'
	| 'source_unreadable'
	| 'already_active'
	/** Covered only by an AI translation; planned again with `aiTranslated: 'retranslate'`. */
	| 'ai_translated';

export interface TranslationPlanItem {
	movieId?: string;
	episodeId?: string;
	requirement: SubtitleRequirement;
	requirementKey: string;
	/** Chosen source, best first among `alternatives`. */
	source: TranslationSourceCandidate | null;
	alternatives: TranslationSourceCandidate[];
	estimate: TranslationEstimate | null;
	skip?: TranslationSkipReason;
	activeJobId?: string;
	/** The AI subtitle a retranslation replaces. */
	replaceSubtitleId?: string;
	/** Kept for enqueueing without reading the file twice. */
	loaded?: LoadedTranslationSource;
}

async function profileAllowsTranslation(profileId: string | undefined): Promise<boolean> {
	if (!profileId) return true;
	const row = db
		.select({ allow: languageProfiles.allowAiTranslation })
		.from(languageProfiles)
		.where(eq(languageProfiles.id, profileId))
		.get();
	return row?.allow ?? true;
}

/**
 * Plan for one movie or episode. With `onlyRequirementKey` (or
 * `onlyRequirementKeys`), only those requirements; with `sourceSubtitleId`,
 * that source instead of the best one.
 *
 * Requirements that only an AI translation covers are left out by default;
 * `aiTranslated: 'skip'` lists them as skipped (so a dialog can offer to
 * retranslate them) and `'retranslate'` plans them, to replace that subtitle.
 */
export async function planTranslation(
	owner: TranslationOwner,
	options: {
		onlyRequirementKey?: string;
		onlyRequirementKeys?: readonly string[];
		sourceSubtitleId?: string;
		aiTranslated?: 'skip' | 'retranslate';
	} = {}
): Promise<TranslationPlanItem[]> {
	const profiles = getLanguageProfileService();
	const ownerIds = 'movieId' in owner ? { movieId: owner.movieId } : { episodeId: owner.episodeId };
	const status =
		'movieId' in owner
			? await profiles.getMovieSubtitleStatus(owner.movieId)
			: await profiles.getEpisodeSubtitleStatus(owner.episodeId);
	const wanted = (key: string) =>
		(!options.onlyRequirementKey || key === options.onlyRequirementKey) &&
		(!options.onlyRequirementKeys || options.onlyRequirementKeys.includes(key));
	const missing = status.missing.filter((r) => wanted(requirementKey(r)));
	const effective =
		missing.length > 0 || options.aiTranslated
			? await profiles.getEffectiveSubtitleRequirements(ownerIds)
			: null;

	// Requirements met only by an AI translation, each AI subtitle once.
	const aiCovered = new Map<string, string>();
	if (options.aiTranslated) {
		const missingKeys = new Set(status.missing.map((r) => requirementKey(r)));
		const replacing = new Set<string>();
		for (const requirement of effective?.requirements ?? []) {
			const key = requirementKey(requirement);
			if (missingKeys.has(key) || aiCovered.has(key) || !wanted(key)) continue;
			if (requirement.variant === 'forced') continue;
			const coverage = requirementCoverage(ownerIds, requirement);
			if (!onlyAiCovers(coverage)) continue;
			const replace = coverage.aiSubtitleIds.find((id) => !replacing.has(id));
			if (!replace) continue;
			replacing.add(replace);
			aiCovered.set(key, replace);
		}
	}
	const requirements = [
		...missing,
		...(effective?.requirements ?? []).filter((r) => aiCovered.has(requirementKey(r)))
	];
	if (requirements.length === 0) return [];

	const allowed = await profileAllowsTranslation(effective?.profile?.id);
	const settings = getTranslationSettings();
	const [backend] = activeBackends();
	const title = await loadTitleContext(ownerIds, { cast: false });

	const items: TranslationPlanItem[] = [];
	for (const requirement of requirements) {
		const key = requirementKey(requirement);
		const item: TranslationPlanItem = {
			...ownerIds,
			requirement,
			requirementKey: key,
			source: null,
			alternatives: [],
			estimate: null
		};
		const replace = aiCovered.get(key);
		if (replace) item.replaceSubtitleId = replace;
		items.push(item);
		const active = subtitleTranslationJobService.activeFor(ownerIds, key);
		if (active) {
			item.skip = 'already_active';
			item.activeJobId = active.id;
			continue;
		}
		if (replace && options.aiTranslated === 'skip') {
			item.skip = 'ai_translated';
			continue;
		}
		if (!backend) {
			item.skip = 'no_backend';
			continue;
		}
		if (!allowed) {
			item.skip = 'not_allowed';
			continue;
		}
		// Forced subtitles come only from a forced source, which in practice
		// does not exist (§ 6); a forced requirement is left to the providers.
		if (requirement.variant === 'forced') {
			item.skip = 'forced';
			continue;
		}
		item.alternatives = await listSourceCandidates(ownerIds, requirement, {
			sourceLanguages: settings.sourceLanguages ?? ['en', 'original'],
			originalLanguage: title?.originalLanguage
		});
		item.source = options.sourceSubtitleId
			? (item.alternatives.find((c) => c.subtitleId === options.sourceSubtitleId) ?? null)
			: (item.alternatives[0] ?? null);
		if (!item.source) {
			item.skip =
				!options.sourceSubtitleId && (await hasImageOnlySource(ownerIds, requirement))
					? 'image_only'
					: 'no_source';
			continue;
		}
		try {
			item.loaded = await loadSource(item.source);
		} catch {
			item.skip = 'source_unreadable';
			continue;
		}
		item.estimate = estimateTranslation({
			text: item.loaded.text,
			format: item.source.format,
			options: translationOptionsFor(settings, item.source.language, requirement.tag),
			model: backend.model,
			kind: backend.kind as BackendKind,
			price: priceFor(backend),
			reviewer: reviewerEstimate(reviewerRow(settings))
		});
	}
	return items;
}

/** Put the translatable items of a plan in the queue. */
export function enqueuePlan(
	items: TranslationPlanItem[],
	trigger: 'manual' | 'scheduled',
	priorityBoost = 0
): Array<EnqueueTranslationJobResult & { item: TranslationPlanItem }> {
	const results: Array<EnqueueTranslationJobResult & { item: TranslationPlanItem }> = [];
	for (const item of items) {
		if (item.skip || !item.source || !item.loaded) continue;
		const result = subtitleTranslationJobService.enqueue({
			movieId: item.movieId ?? null,
			episodeId: item.episodeId ?? null,
			movieFileId: item.source.movieFileId,
			requirementKey: item.requirementKey,
			targetLanguage: item.requirement.tag,
			isForced: false,
			isHearingImpaired: item.source.isHearingImpaired,
			source:
				item.source.kind === 'embedded'
					? {
							kind: 'embedded',
							streamIndex: item.source.streamIndex,
							language: item.source.language,
							hash: item.loaded.hash
						}
					: {
							kind: 'sidecar',
							subtitleId: item.source.subtitleId,
							language: item.source.language,
							hash: item.loaded.hash
						},
			trigger,
			priorityBoost,
			estimatedCostUsd: item.estimate?.costUsd ?? null,
			replaceSubtitleId: item.replaceSubtitleId ?? null
		});
		results.push({ ...result, item });
	}
	return results;
}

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
import { activeBackends, priceFor } from './backends-store.js';
import { subtitleTranslationJobService, type EnqueueTranslationJobResult } from './jobs.js';
import { getTranslationSettings, translationOptionsFor } from './settings.js';
import {
	listSourceCandidates,
	loadSource,
	type LoadedTranslationSource,
	type TranslationSourceCandidate
} from './source.js';
import { loadTitleContext } from './title-context.js';

export type TranslationOwner = { movieId: string } | { episodeId: string };

export type TranslationSkipReason =
	'no_backend' | 'not_allowed' | 'forced' | 'no_source' | 'source_unreadable' | 'already_active';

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
 */
export async function planTranslation(
	owner: TranslationOwner,
	options: {
		onlyRequirementKey?: string;
		onlyRequirementKeys?: readonly string[];
		sourceSubtitleId?: string;
	} = {}
): Promise<TranslationPlanItem[]> {
	const profiles = getLanguageProfileService();
	const ownerIds = 'movieId' in owner ? { movieId: owner.movieId } : { episodeId: owner.episodeId };
	const status =
		'movieId' in owner
			? await profiles.getMovieSubtitleStatus(owner.movieId)
			: await profiles.getEpisodeSubtitleStatus(owner.episodeId);
	const missing = status.missing.filter((r) => {
		const key = requirementKey(r);
		if (options.onlyRequirementKey && key !== options.onlyRequirementKey) return false;
		if (options.onlyRequirementKeys && !options.onlyRequirementKeys.includes(key)) return false;
		return true;
	});
	if (missing.length === 0) return [];

	const effective = await profiles.getEffectiveSubtitleRequirements(ownerIds);
	const allowed = await profileAllowsTranslation(effective?.profile?.id);
	const settings = getTranslationSettings();
	const [backend] = activeBackends();
	const title = await loadTitleContext(ownerIds, { cast: false });

	const items: TranslationPlanItem[] = [];
	for (const requirement of missing) {
		const key = requirementKey(requirement);
		const item: TranslationPlanItem = {
			...ownerIds,
			requirement,
			requirementKey: key,
			source: null,
			alternatives: [],
			estimate: null
		};
		items.push(item);
		const active = subtitleTranslationJobService.activeFor(ownerIds, key);
		if (active) {
			item.skip = 'already_active';
			item.activeJobId = active.id;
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
			item.skip = 'no_source';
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
			price: priceFor(backend)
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
			estimatedCostUsd: item.estimate?.costUsd ?? null
		});
		results.push({ ...result, item });
	}
	return results;
}

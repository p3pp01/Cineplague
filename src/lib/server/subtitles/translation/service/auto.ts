/**
 * Automatic translation (§ 5.1): find the missing subtitles the providers did
 * not deliver and queue a translation for them. It only queues; the worker
 * translates, and the spending caps apply there.
 *
 * Nothing runs without a monthly budget: automatic jobs spend without anyone
 * confirming an estimate, so they need a cap the admin chose.
 *
 * A requirement is taken when automatic translation is on, a monthly budget
 * is set, a backend is active, the item's language profile allows it, the
 * requirement is not forced, the providers failed at least
 * `autoAfterFailedSearches` times (or no provider is enabled), a source
 * exists, and no job for the same item, requirement and source is active or
 * already settled.
 */

import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, movies, series, subtitleSearchState } from '#lib/server/db/schema.js';
import { TaskCancelledException } from '#lib/server/tasks/TaskCancelledException.js';
import { activeBackends } from './backends-store.js';
import { subtitleTranslationJobService } from './jobs.js';
import { enqueuePlan, planTranslation, type TranslationOwner } from './plan.js';
import { getTranslationSettings } from './settings.js';

export interface AutoTranslationCandidate {
	owner: TranslationOwner;
	/** Requirements to consider; undefined means every missing one. */
	requirementKeys?: string[];
}

export interface AutoTranslationResult {
	/** Why nothing was looked at, when that is the case. */
	skipped?: 'disabled' | 'no_budget' | 'no_backend' | 'budget_reached';
	candidates: number;
	queued: number;
	alreadyQueued: number;
	/** Not queued because a job for the same source already ended. */
	settled: number;
	/** Not translatable now: not allowed, forced, no source, unreadable source. */
	notTranslatable: number;
	errors: number;
}

const wantsEpisodeSubtitles = sql`coalesce(${episodes.wantsSubtitlesOverride}, ${series.wantsSubtitles}) = 1`;

/**
 * Items to look at, in watching order: movies by title, then each series by
 * title, its episodes by season and number.
 */
export function findAutoTranslationCandidates(options: {
	minFailedAttempts: number;
	/** False when no subtitle provider is enabled: then every missing subtitle counts. */
	providersEnabled: boolean;
}): AutoTranslationCandidate[] {
	const movieWhere = and(
		eq(movies.hasFile, true),
		eq(movies.wantsSubtitles, true),
		eq(movies.monitored, true)
	);
	const episodeWhere = and(
		eq(episodes.hasFile, true),
		eq(episodes.monitored, true),
		eq(series.monitored, true),
		wantsEpisodeSubtitles
	);

	if (!options.providersEnabled) {
		const movieRows = db
			.select({ id: movies.id })
			.from(movies)
			.where(movieWhere)
			.orderBy(asc(movies.title))
			.all();
		const episodeRows = db
			.select({ id: episodes.id })
			.from(episodes)
			.innerJoin(series, eq(series.id, episodes.seriesId))
			.where(episodeWhere)
			.orderBy(asc(series.title), asc(episodes.seasonNumber), asc(episodes.episodeNumber))
			.all();
		return [
			...movieRows.map((r) => ({ owner: { movieId: r.id } })),
			...episodeRows.map((r) => ({ owner: { episodeId: r.id } }))
		];
	}

	const minFailed = Math.max(0, options.minFailedAttempts);
	const movieRows = db
		.select({ id: movies.id, key: subtitleSearchState.requirementKey })
		.from(subtitleSearchState)
		.innerJoin(movies, eq(movies.id, subtitleSearchState.ownerId))
		.where(
			and(
				eq(subtitleSearchState.ownerType, 'movie'),
				gte(subtitleSearchState.failedAttempts, minFailed),
				movieWhere
			)
		)
		.orderBy(asc(movies.title))
		.all();
	const episodeRows = db
		.select({ id: episodes.id, key: subtitleSearchState.requirementKey })
		.from(subtitleSearchState)
		.innerJoin(episodes, eq(episodes.id, subtitleSearchState.ownerId))
		.innerJoin(series, eq(series.id, episodes.seriesId))
		.where(
			and(
				eq(subtitleSearchState.ownerType, 'episode'),
				gte(subtitleSearchState.failedAttempts, minFailed),
				episodeWhere
			)
		)
		.orderBy(asc(series.title), asc(episodes.seasonNumber), asc(episodes.episodeNumber))
		.all();

	const grouped = new Map<string, AutoTranslationCandidate>();
	for (const row of movieRows) {
		const id = `movie:${row.id}`;
		const entry = grouped.get(id) ?? { owner: { movieId: row.id }, requirementKeys: [] };
		entry.requirementKeys!.push(row.key);
		grouped.set(id, entry);
	}
	for (const row of episodeRows) {
		const id = `episode:${row.id}`;
		const entry = grouped.get(id) ?? { owner: { episodeId: row.id }, requirementKeys: [] };
		entry.requirementKeys!.push(row.key);
		grouped.set(id, entry);
	}
	return [...grouped.values()];
}

export interface AutoTranslationDeps {
	/** Whether at least one subtitle provider is enabled (throttled ones count). */
	providersEnabled: () => Promise<boolean>;
	/** Throws when the task was cancelled. */
	checkCancelled?: () => void;
	/** For tests. */
	plan?: typeof planTranslation;
}

export async function runAutoTranslation(
	deps: AutoTranslationDeps
): Promise<AutoTranslationResult> {
	const result: AutoTranslationResult = {
		candidates: 0,
		queued: 0,
		alreadyQueued: 0,
		settled: 0,
		notTranslatable: 0,
		errors: 0
	};
	const settings = getTranslationSettings();
	if (!settings.autoEnabled) return { ...result, skipped: 'disabled' };
	if (settings.monthlyBudgetUsd === null) return { ...result, skipped: 'no_budget' };
	if (activeBackends().length === 0) return { ...result, skipped: 'no_backend' };
	// Jobs queued past the budget would only stop at their first call.
	if (subtitleTranslationJobService.monthSpendUsd() >= settings.monthlyBudgetUsd) {
		return { ...result, skipped: 'budget_reached' };
	}

	const candidates = findAutoTranslationCandidates({
		minFailedAttempts: settings.autoAfterFailedSearches,
		providersEnabled: await deps.providersEnabled()
	});
	result.candidates = candidates.length;

	// Later items get a lower priority, so the queue follows watching order and
	// a manual request (priority 10) still goes first.
	let order = 0;
	for (const candidate of candidates) {
		deps.checkCancelled?.();
		try {
			const items = await (deps.plan ?? planTranslation)(candidate.owner, {
				onlyRequirementKeys: candidate.requirementKeys
			});
			const ready = items.filter((item) => {
				if (item.skip === 'already_active') {
					result.alreadyQueued++;
					return false;
				}
				if (item.skip) {
					result.notTranslatable++;
					return false;
				}
				const settled = subtitleTranslationJobService.hasSettledJob({
					movieId: item.movieId,
					episodeId: item.episodeId,
					requirementKey: item.requirementKey,
					sourceHash: item.loaded!.hash
				});
				if (settled) result.settled++;
				return !settled;
			});
			for (const item of ready) {
				const [queued] = enqueuePlan([item], 'scheduled', -order++);
				if (!queued) continue;
				if (queued.existing) result.alreadyQueued++;
				else result.queued++;
			}
		} catch (error) {
			if (error instanceof TaskCancelledException) throw error;
			result.errors++;
		}
	}
	return result;
}

/** Default for `providersEnabled`: any provider enabled, throttled or not. */
export async function anySubtitleProviderEnabled(): Promise<boolean> {
	const { getSubtitleProviderManager } = await import('../../services/SubtitleProviderManager.js');
	const providers = await getSubtitleProviderManager().getProviders();
	return providers.some((p) => p.enabled);
}

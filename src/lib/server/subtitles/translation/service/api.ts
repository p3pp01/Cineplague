/**
 * Request schemas and helpers shared by the /api/subtitles/translation routes.
 */

import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, episodes, movies, series } from '#lib/server/db/schema.js';
import { BACKEND_KINDS } from './backends-store.js';
import {
	enqueuePlan,
	planTranslation,
	type TranslationOwner,
	type TranslationPlanItem
} from './plan.js';
import type { TranslationJob } from './jobs.js';
import type { TranslationCostBreakdown } from '#lib/types/subtitle-translation.js';

const priceSchema = z.object({
	input: z.number().min(0),
	cachedInput: z.number().min(0),
	cacheWrite: z.number().min(0),
	output: z.number().min(0)
});

const backendSettingsSchema = z
	.object({
		effort: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
		requestsPerMinute: z.number().int().positive().optional(),
		prices: priceSchema.optional()
	})
	.nullable();

export const backendCreateSchema = z.object({
	name: z.string().trim().min(1).max(100),
	kind: z.enum(BACKEND_KINDS as [string, ...string[]]),
	enabled: z.boolean().optional(),
	priority: z.number().int().min(0).max(1000).optional(),
	baseUrl: z
		.string()
		.trim()
		.url()
		.refine((url) => /^https?:\/\//i.test(url), 'The base URL must use http or https')
		.nullable()
		.optional()
		.or(z.literal('')),
	apiKey: z.string().max(4096).nullable().optional(),
	model: z.string().trim().min(1).max(200),
	settings: backendSettingsSchema.optional()
});

export const backendUpdateSchema = backendCreateSchema.partial();

export const translationSettingsSchema = z
	.object({
		autoEnabled: z.boolean(),
		autoAfterFailedSearches: z.number().int().min(0).max(100),
		sourceLanguages: z.array(z.string().trim().min(2).max(35)).min(1).max(10),
		translateSigns: z.boolean(),
		translateSongs: z.boolean(),
		honorifics: z.enum(['as-source', 'keep', 'adapt']),
		characterSheet: z.boolean(),
		maxCostPerJobUsd: z.number().min(0).nullable(),
		monthlyBudgetUsd: z.number().min(0).nullable(),
		sceneGapMs: z.number().int().min(1000).max(600_000),
		batchMin: z.number().int().min(1).max(200),
		batchMax: z.number().int().min(1).max(400),
		readingSpeedCps: z.number().int().min(8).max(40),
		maxLineChars: z.number().int().min(20).max(80),
		shortenLongLines: z.boolean(),
		shortenThresholdPercent: z.number().int().min(0).max(200),
		reviewBackendId: z.string().trim().min(1).max(100).nullable()
	})
	.partial()
	.refine((s) => s.batchMin === undefined || s.batchMax === undefined || s.batchMin <= s.batchMax, {
		message: 'batchMin must not exceed batchMax'
	});

/** What to translate: one movie, one episode, a season or a whole series. */
export const translationScopeSchema = z
	.object({
		movieId: z.string().min(1).optional(),
		episodeId: z.string().min(1).optional(),
		seriesId: z.string().min(1).optional(),
		seasonNumber: z.number().int().min(0).optional(),
		requirementKey: z.string().min(1).optional(),
		/** Only for a single movie or episode. */
		sourceSubtitleId: z.string().min(1).optional(),
		/** Also translate again what only an AI translation covers, replacing it. */
		retranslate: z.boolean().optional()
	})
	.refine((s) => [s.movieId, s.episodeId, s.seriesId].filter(Boolean).length === 1, {
		message: 'Give exactly one of movieId, episodeId and seriesId'
	})
	.refine((s) => !s.sourceSubtitleId || !s.seriesId, {
		message: 'A source can only be chosen for a single movie or episode'
	});

export type TranslationScope = z.infer<typeof translationScopeSchema>;

const languageSchema = z
	.string()
	.trim()
	.min(2)
	.max(35)
	.regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);

/** A user edit of the series or film memory (§ 11.5). */
export const memoryEditSchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('character'),
		name: z.string().trim().min(1).max(60),
		gender: z.enum(['female', 'male', 'group', 'unknown']),
		aliases: z.array(z.string().trim().min(1).max(60)).max(8),
		note: z.string().trim().max(160)
	}),
	z.object({
		kind: z.literal('term'),
		source: z.string().trim().min(1).max(100),
		target: z.string().trim().min(1).max(100),
		termKind: z.enum(['name', 'place', 'term', 'other']),
		note: z.string().trim().max(200)
	}),
	z.object({ kind: z.literal('note'), text: z.string().trim().min(1).max(500) }),
	z.object({
		kind: z.literal('summary'),
		episodeId: z.string().min(1),
		text: z.string().trim().min(1).max(1500)
	})
]);

export const memorySaveSchema = z.object({
	language: languageSchema,
	/** The entry to change; without it a new one is added. */
	id: z.string().min(1).optional(),
	entry: memoryEditSchema
});

export const memoryLockSchema = z.object({ id: z.string().min(1), locked: z.boolean() });

export const memoryLanguageSchema = languageSchema;

/** The movie or episodes of a scope; a season or series in watching order, files only. */
export function ownersForScope(scope: TranslationScope): TranslationOwner[] {
	if (scope.movieId) return [{ movieId: scope.movieId }];
	if (scope.episodeId) return [{ episodeId: scope.episodeId }];
	const seriesId = scope.seriesId!;
	const withFiles = new Set(
		db
			.select({ episodeIds: episodeFiles.episodeIds })
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId))
			.all()
			.flatMap((f) => (f.episodeIds as string[] | null) ?? [])
	);
	if (withFiles.size === 0) return [];
	return db
		.select({ id: episodes.id })
		.from(episodes)
		.where(
			and(
				eq(episodes.seriesId, seriesId),
				inArray(episodes.id, [...withFiles]),
				scope.seasonNumber !== undefined ? eq(episodes.seasonNumber, scope.seasonNumber) : undefined
			)
		)
		.orderBy(asc(episodes.seasonNumber), asc(episodes.episodeNumber))
		.all()
		.map((e) => ({ episodeId: e.id }));
}

export interface TranslationScopePlan {
	items: TranslationPlanItem[];
	/** Items that would be queued, and their estimated total. */
	translatable: number;
	estimatedCostUsd: number | null;
	costBreakdown: TranslationCostBreakdown;
	sourceLanguages: Record<string, number>;
}

export async function planScope(scope: TranslationScope): Promise<TranslationScopePlan> {
	const items: TranslationPlanItem[] = [];
	for (const owner of ownersForScope(scope)) {
		items.push(
			...(await planTranslation(owner, {
				onlyRequirementKey: scope.requirementKey,
				sourceSubtitleId: scope.sourceSubtitleId,
				aiTranslated: scope.retranslate ? 'retranslate' : 'skip'
			}))
		);
	}
	const ready = items.filter((i) => !i.skip);
	let estimatedCostUsd: number | null = 0;
	let translationCostUsd: number | null = 0;
	let reviewCostUsd: number | null = 0;
	let hasReviewer = false;
	const add = (sum: number | null, cost: number | null) =>
		sum === null || cost === null ? null : sum + cost;
	const sourceLanguages: Record<string, number> = {};
	for (const item of ready) {
		estimatedCostUsd = add(estimatedCostUsd, item.estimate?.costUsd ?? null);
		translationCostUsd = add(translationCostUsd, item.estimate?.translationCostUsd ?? null);
		if (item.estimate?.hasReviewer) {
			hasReviewer = true;
			reviewCostUsd = add(reviewCostUsd, item.estimate.reviewCostUsd);
		}
		const lang = item.source!.language;
		sourceLanguages[lang] = (sourceLanguages[lang] ?? 0) + 1;
	}
	return {
		items,
		translatable: ready.length,
		estimatedCostUsd,
		costBreakdown: {
			translationUsd: translationCostUsd,
			reviewUsd: hasReviewer ? reviewCostUsd : null,
			hasReviewer
		},
		sourceLanguages
	};
}

/** Queue a scope; earlier episodes get a higher priority, so a series runs in order. */
export function enqueueScopePlan(plan: TranslationScopePlan, trigger: 'manual' | 'scheduled') {
	const ready = plan.items.filter((i) => !i.skip);
	return ready.flatMap((item, index) => enqueuePlan([item], trigger, ready.length - index));
}

/** API view of a plan item: no file contents. */
export function planItemView(item: TranslationPlanItem) {
	const { loaded: _loaded, ...rest } = item;
	return {
		...rest,
		source: item.source && { ...item.source, path: undefined },
		alternatives: item.alternatives.map((a) => ({ ...a, path: undefined }))
	};
}

/** A job as the pages show it: with the title it belongs to and a link to it. */
export interface TranslationJobView extends TranslationJob {
	label: string;
	href: string | null;
}

/** A job's result for the client: the raw lines kept to undo the review stay on the server. */
function clientResult(result: TranslationJob['result']): TranslationJob['result'] {
	const review = result?.review as { units?: unknown } | null | undefined;
	if (!review?.units) return result;
	const { units: _units, ...rest } = review;
	return { ...result, review: rest };
}

export function describeTranslationJobs(jobs: TranslationJob[]): TranslationJobView[] {
	const movieIds = [...new Set(jobs.map((j) => j.movieId).filter((id): id is string => !!id))];
	const episodeIds = [...new Set(jobs.map((j) => j.episodeId).filter((id): id is string => !!id))];
	const movieRows = movieIds.length
		? db
				.select({ id: movies.id, title: movies.title, year: movies.year })
				.from(movies)
				.where(inArray(movies.id, movieIds))
				.all()
		: [];
	const episodeRows = episodeIds.length
		? db
				.select({
					id: episodes.id,
					seriesId: episodes.seriesId,
					season: episodes.seasonNumber,
					episode: episodes.episodeNumber,
					seriesTitle: series.title
				})
				.from(episodes)
				.innerJoin(series, eq(series.id, episodes.seriesId))
				.where(inArray(episodes.id, episodeIds))
				.all()
		: [];
	const movieById = new Map(movieRows.map((m) => [m.id, m]));
	const episodeById = new Map(episodeRows.map((e) => [e.id, e]));
	const pad = (n: number) => String(n).padStart(2, '0');
	return jobs.map((job) => {
		if (job.movieId) {
			const movie = movieById.get(job.movieId);
			return {
				...job,
				result: clientResult(job.result),
				label: movie ? `${movie.title}${movie.year ? ` (${movie.year})` : ''}` : job.movieId,
				href: movie ? `/library/movie/${movie.id}` : null
			};
		}
		const episode = job.episodeId ? episodeById.get(job.episodeId) : undefined;
		return {
			...job,
			result: clientResult(job.result),
			label: episode
				? `${episode.seriesTitle} S${pad(episode.season)}E${pad(episode.episode)}`
				: (job.episodeId ?? ''),
			href: episode ? `/library/tv/${episode.seriesId}` : null
		};
	});
}

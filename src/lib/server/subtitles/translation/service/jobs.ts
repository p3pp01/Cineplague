/**
 * Queue of AI translation jobs (subtitle_translation_jobs), modelled on the
 * search queue: atomic claim, one active job per dedupe key, retries with
 * back-off, cooperative cancel, recovery after a restart. Finished model calls
 * are cached per job (subtitle_translation_batches), so a job that restarts
 * does not pay for them twice.
 */

import { EventEmitter } from 'node:events';
import { and, asc, desc, eq, gte, inArray, isNull, like, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodes,
	subtitleTranslationBatches,
	subtitleTranslationComparisons,
	subtitleTranslationJobs
} from '#lib/server/db/schema.js';
import type { TokenUsage } from '../types.js';
import type { TranslationJobProgress } from '#lib/shared/subtitle-translation-progress.js';

export type TranslationJob = typeof subtitleTranslationJobs.$inferSelect;
export type TranslationJobStatus =
	'queued' | 'running' | 'completed' | 'superseded' | 'needs_attention' | 'failed' | 'cancelled';

export const ACTIVE_STATUSES: TranslationJobStatus[] = ['queued', 'running', 'needs_attention'];

/** Statuses a job ends in; each end emits `finished` on the service's events. */
export const FINISHED_STATUSES: TranslationJobStatus[] = [
	'completed',
	'needs_attention',
	'superseded',
	'cancelled'
];

/** Start of the reason a job stops on when this month's budget would be exceeded. */
export const BUDGET_ATTENTION_PREFIX = "This month's AI translation budget";

/**
 * Why a scheduled job stops when no monthly budget is set: automatic
 * translation spends without anyone confirming an estimate, so it runs only
 * under a cap the admin chose.
 */
export const NO_BUDGET_ATTENTION =
	'Automatic translation needs a monthly budget: set one in Settings > Integrations > AI translation';

/** Manual jobs go before scheduled ones. */
export const TRANSLATION_JOB_PRIORITY = { manual: 10, scheduled: 0 } as const;

/** Delays before retrying a job that failed (network, provider outage). */
export const TRANSLATION_RETRY_DELAYS_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

export interface EnqueueTranslationJobInput {
	movieId?: string | null;
	episodeId?: string | null;
	movieFileId?: string | null;
	requirementKey: string;
	targetLanguage: string;
	isForced: boolean;
	isHearingImpaired: boolean;
	source: {
		kind: 'sidecar' | 'embedded';
		subtitleId?: string | null;
		streamIndex?: number | null;
		language: string;
		hash: string;
	};
	trigger: 'manual' | 'scheduled';
	/** Added to the trigger priority (e.g. to keep a series in watching order). */
	priorityBoost?: number;
	estimatedCostUsd?: number | null;
	/** "Retranslate": the AI subtitle the result replaces. */
	replaceSubtitleId?: string | null;
}

export interface EnqueueTranslationJobResult {
	jobId: string;
	/** True when an active job for the same item, requirement and source already existed. */
	existing: boolean;
}

export type TranslationJobCancelResult =
	'cancelled' | 'cancel_requested' | 'not_found' | 'finished';
export type TranslationJobRetryResult = 'requeued' | 'not_found' | 'not_retryable';

export function translationDedupeKey(input: {
	movieId?: string | null;
	episodeId?: string | null;
	requirementKey: string;
	sourceHash: string;
}): string {
	const owner = input.movieId ? `movie:${input.movieId}` : `episode:${input.episodeId}`;
	return `${owner}:${input.requirementKey}:${input.sourceHash}`;
}

/**
 * Watching order (§ 8.4, D15): an episode job waits while an earlier episode
 * of the same series, into the same language, is running or queued and due,
 * so it can start from that episode's summary. One that failed, needs
 * attention or waits for a retry does not hold the next ones back. Specials
 * (season 0) never hold back the regular seasons.
 */
function notWaitingForEarlierEpisode(timestamp: string) {
	return sql`not exists (
		select 1
		from ${subtitleTranslationJobs} as earlier_job
		join ${episodes} as earlier on earlier.id = earlier_job.episode_id
		join ${episodes} as current on current.id = ${subtitleTranslationJobs.episodeId}
		where earlier_job.id != ${subtitleTranslationJobs.id}
			and earlier_job.target_language = ${subtitleTranslationJobs.targetLanguage}
			and earlier_job.cancel_requested = 0
			and (
				earlier_job.status = 'running'
				or (
					earlier_job.status = 'queued'
					and (earlier_job.next_attempt_at is null or earlier_job.next_attempt_at <= ${timestamp})
				)
			)
			and earlier.series_id = current.series_id
			and (earlier.season_number > 0 or current.season_number = 0)
			and (
				earlier.season_number < current.season_number
				or (
					earlier.season_number = current.season_number
					and earlier.episode_number < current.episode_number
				)
			)
	)`;
}

export interface CachedCall {
	output: unknown;
}

export class SubtitleTranslationJobService {
	/** Emits `enqueued` (wakes the worker) and `updated` (job id; for live pages). */
	readonly events = new EventEmitter();

	constructor(private readonly now: () => Date = () => new Date()) {}

	enqueue(input: EnqueueTranslationJobInput): EnqueueTranslationJobResult {
		if (!input.movieId === !input.episodeId) {
			throw new Error('A translation job needs exactly one of movieId and episodeId');
		}
		const dedupeKey = translationDedupeKey({
			movieId: input.movieId,
			episodeId: input.episodeId,
			requirementKey: input.requirementKey,
			sourceHash: input.source.hash
		});
		const timestamp = this.now().toISOString();
		const result = db.transaction((tx) => {
			const active = tx
				.select({ id: subtitleTranslationJobs.id })
				.from(subtitleTranslationJobs)
				.where(
					and(
						eq(subtitleTranslationJobs.dedupeKey, dedupeKey),
						inArray(subtitleTranslationJobs.status, ACTIVE_STATUSES)
					)
				)
				.get();
			if (active) return { jobId: active.id, existing: true };
			const inserted = tx
				.insert(subtitleTranslationJobs)
				.values({
					movieId: input.movieId ?? null,
					episodeId: input.episodeId ?? null,
					movieFileId: input.movieFileId ?? null,
					requirementKey: input.requirementKey,
					targetLanguage: input.targetLanguage,
					isForced: input.isForced,
					isHearingImpaired: input.isHearingImpaired,
					sourceKind: input.source.kind,
					sourceSubtitleId: input.source.subtitleId ?? null,
					sourceStreamIndex: input.source.streamIndex ?? null,
					sourceLanguage: input.source.language,
					sourceHash: input.source.hash,
					replaceSubtitleId: input.replaceSubtitleId ?? null,
					status: 'queued',
					trigger: input.trigger,
					priority: TRANSLATION_JOB_PRIORITY[input.trigger] + (input.priorityBoost ?? 0),
					estimatedCostUsd: input.estimatedCostUsd ?? null,
					dedupeKey,
					createdAt: timestamp,
					updatedAt: timestamp
				})
				.returning({ id: subtitleTranslationJobs.id })
				.get();
			return { jobId: inserted.id, existing: false };
		});
		if (!result.existing) {
			this.events.emit('enqueued', result.jobId);
			this.events.emit('updated', result.jobId);
		}
		return result;
	}

	/** Most urgent due job, marked running with its attempt counted. */
	claimNext(): TranslationJob | null {
		const timestamp = this.now().toISOString();
		const job = db.transaction((tx) => {
			const candidate = tx
				.select()
				.from(subtitleTranslationJobs)
				.where(
					and(
						eq(subtitleTranslationJobs.status, 'queued'),
						eq(subtitleTranslationJobs.cancelRequested, false),
						or(
							isNull(subtitleTranslationJobs.nextAttemptAt),
							lte(subtitleTranslationJobs.nextAttemptAt, timestamp)
						),
						notWaitingForEarlierEpisode(timestamp)
					)
				)
				.orderBy(desc(subtitleTranslationJobs.priority), asc(subtitleTranslationJobs.createdAt))
				.limit(1)
				.get();
			if (!candidate) return null;
			return (
				tx
					.update(subtitleTranslationJobs)
					.set({
						status: 'running',
						attempt: candidate.attempt + 1,
						startedAt: timestamp,
						updatedAt: timestamp
					})
					.where(
						and(
							eq(subtitleTranslationJobs.id, candidate.id),
							eq(subtitleTranslationJobs.status, 'queued')
						)
					)
					.returning()
					.get() ?? null
			);
		});
		if (job) this.events.emit('updated', job.id);
		return job;
	}

	/** When the next waiting job becomes due, or null when none is waiting. */
	nextDueAt(): Date | null {
		const row = db
			.select({
				next: sql<string | null>`min(coalesce(${subtitleTranslationJobs.nextAttemptAt}, ''))`
			})
			.from(subtitleTranslationJobs)
			.where(
				and(
					eq(subtitleTranslationJobs.status, 'queued'),
					eq(subtitleTranslationJobs.cancelRequested, false)
				)
			)
			.get();
		if (!row || row.next === null) return null;
		return row.next === '' ? this.now() : new Date(row.next);
	}

	private update(id: string, patch: Partial<TranslationJob>): void {
		db.update(subtitleTranslationJobs)
			.set({ ...patch, updatedAt: this.now().toISOString() })
			.where(eq(subtitleTranslationJobs.id, id))
			.run();
		this.events.emit('updated', id);
	}

	setProgress(id: string, current: number, total: number, costUsd?: number | null): void {
		this.update(id, {
			progressCurrent: current,
			progressTotal: total,
			...(costUsd !== undefined ? { costUsd } : {})
		});
	}

	/**
	 * A source file was re-timed in place (synced to its video): the active
	 * jobs that read it follow the new text, so its changed hash does not
	 * supersede them. A job whose new key another active job already holds
	 * keeps the old one.
	 */
	updateSourceHash(sourceSubtitleId: string, from: string, to: string): void {
		const rows = db
			.select()
			.from(subtitleTranslationJobs)
			.where(
				and(
					eq(subtitleTranslationJobs.sourceSubtitleId, sourceSubtitleId),
					eq(subtitleTranslationJobs.sourceHash, from),
					inArray(subtitleTranslationJobs.status, ACTIVE_STATUSES)
				)
			)
			.all();
		for (const row of rows) {
			try {
				this.update(row.id, {
					sourceHash: to,
					dedupeKey: translationDedupeKey({ ...row, sourceHash: to })
				});
			} catch {
				// Unique active key taken: leave this job as it was.
			}
		}
	}

	/** Live phase, counters and event log (see TranslationProgressRecorder). */
	/** Replace a finished job's result summary (e.g. after undoing its review). */
	setResult(id: string, result: Record<string, unknown>): void {
		this.update(id, { result });
	}

	setProgressDetail(id: string, detail: TranslationJobProgress): void {
		this.update(id, { progressDetail: detail });
	}

	/** Record which backend and model run the job, and the estimate. */
	setRunInfo(
		id: string,
		info: { backendId: string; model: string; estimatedCostUsd?: number | null }
	): void {
		this.update(id, {
			backendId: info.backendId,
			model: info.model,
			...(info.estimatedCostUsd !== undefined ? { estimatedCostUsd: info.estimatedCostUsd } : {})
		});
	}

	markCompleted(
		id: string,
		outcome: {
			resultSubtitleId: string;
			costUsd: number | null;
			usage: TokenUsage;
			result: Record<string, unknown>;
		}
	): void {
		const timestamp = this.now().toISOString();
		this.update(id, {
			status: 'completed',
			resultSubtitleId: outcome.resultSubtitleId,
			costUsd: outcome.costUsd,
			tokensIn: outcome.usage.inputTokens + outcome.usage.cacheWriteTokens,
			tokensCached: outcome.usage.cachedInputTokens,
			tokensOut: outcome.usage.outputTokens,
			result: outcome.result,
			lastError: null,
			completedAt: timestamp
		});
		this.events.emit('finished', id);
	}

	/** Ended without writing: a real subtitle arrived, or the requirement is met. */
	markSuperseded(id: string, reason: string, costUsd?: number | null): void {
		this.update(id, {
			status: 'superseded',
			lastError: reason,
			...(costUsd !== undefined ? { costUsd } : {}),
			completedAt: this.now().toISOString()
		});
		this.events.emit('finished', id);
	}

	/** Needs the user: over a spending cap, dialogue not translatable, no source. */
	markNeedsAttention(
		id: string,
		reason: string,
		extra: { costUsd?: number | null; result?: Record<string, unknown> } = {}
	): void {
		this.update(id, {
			status: 'needs_attention',
			lastError: reason,
			...(extra.costUsd !== undefined ? { costUsd: extra.costUsd } : {}),
			...(extra.result ? { result: extra.result } : {}),
			completedAt: this.now().toISOString()
		});
		this.events.emit('finished', id);
	}

	/** A run that failed for a reason worth retrying later (network, outage). */
	markFailedAttempt(
		id: string,
		error: string,
		costUsd?: number | null
	): 'retry_scheduled' | 'needs_attention' {
		const job = this.getJob(id);
		if (!job) return 'needs_attention';
		if (job.attempt >= job.maxAttempts) {
			this.markNeedsAttention(id, error, { costUsd });
			return 'needs_attention';
		}
		const delay =
			TRANSLATION_RETRY_DELAYS_MS[
				Math.min(job.attempt - 1, TRANSLATION_RETRY_DELAYS_MS.length - 1)
			];
		this.update(id, {
			status: 'queued',
			lastError: error,
			nextAttemptAt: new Date(this.now().getTime() + delay).toISOString(),
			...(costUsd !== undefined ? { costUsd } : {})
		});
		return 'retry_scheduled';
	}

	/**
	 * A run stopped by a shutdown: back to the queue at once with its attempt
	 * given back, since the restart is not the job's fault.
	 */
	markInterrupted(id: string, costUsd?: number | null): void {
		const job = this.getJob(id);
		if (!job || job.status !== 'running') return;
		this.update(id, {
			status: 'queued',
			attempt: Math.max(job.attempt - 1, 0),
			lastError: 'Interrupted by a restart',
			nextAttemptAt: null,
			...(costUsd !== undefined ? { costUsd } : {})
		});
	}

	markCancelled(id: string): void {
		this.update(id, {
			status: 'cancelled',
			cancelRequested: false,
			completedAt: this.now().toISOString()
		});
		this.events.emit('finished', id);
	}

	/** At startup: running jobs were interrupted; back to the queue, or give up after max attempts. */
	recoverInterrupted(): { requeued: number; needsAttention: number } {
		const running = db
			.select()
			.from(subtitleTranslationJobs)
			.where(eq(subtitleTranslationJobs.status, 'running'))
			.all();
		let requeued = 0;
		let needsAttention = 0;
		for (const job of running) {
			if (job.cancelRequested) {
				this.markCancelled(job.id);
			} else if (job.attempt >= job.maxAttempts) {
				this.markNeedsAttention(job.id, 'Interrupted by restarts too many times');
				needsAttention++;
			} else {
				this.update(job.id, {
					status: 'queued',
					lastError: 'Interrupted by a restart',
					nextAttemptAt: null
				});
				requeued++;
			}
		}
		return { requeued, needsAttention };
	}

	/** A waiting job ends now; a running one is flagged and stops at its next call. */
	requestCancel(id: string): TranslationJobCancelResult {
		const job = this.getJob(id);
		if (!job) return 'not_found';
		if (job.status === 'queued' || job.status === 'needs_attention') {
			this.markCancelled(id);
			return 'cancelled';
		}
		if (job.status === 'running') {
			this.update(id, { cancelRequested: true });
			return 'cancel_requested';
		}
		return 'finished';
	}

	isCancelRequested(id: string): boolean {
		return (
			db
				.select({ c: subtitleTranslationJobs.cancelRequested })
				.from(subtitleTranslationJobs)
				.where(eq(subtitleTranslationJobs.id, id))
				.get()?.c ?? false
		);
	}

	/** Put a job that ended (needs attention, failed, cancelled) back in the queue. */
	retry(id: string): TranslationJobRetryResult {
		const job = this.getJob(id);
		if (!job) return 'not_found';
		if (!['needs_attention', 'failed', 'cancelled', 'superseded'].includes(job.status)) {
			return 'not_retryable';
		}
		const clash = db
			.select({ id: subtitleTranslationJobs.id })
			.from(subtitleTranslationJobs)
			.where(
				and(
					eq(subtitleTranslationJobs.dedupeKey, job.dedupeKey),
					inArray(subtitleTranslationJobs.status, ['queued', 'running'])
				)
			)
			.get();
		if (clash) return 'not_retryable';
		this.update(id, {
			status: 'queued',
			attempt: 0,
			cancelRequested: false,
			nextAttemptAt: null,
			lastError: null,
			completedAt: null,
			notifiedAt: null
		});
		this.events.emit('enqueued', id);
		return 'requeued';
	}

	/**
	 * Jobs of one movie, or of all episodes of one series, in the given
	 * statuses; `unnotified` keeps only those not yet in a notification.
	 */
	titleJobs(
		title: { movieId: string } | { seriesId: string },
		statuses: TranslationJobStatus[],
		options: { unnotified?: boolean } = {}
	): TranslationJob[] {
		const owner =
			'movieId' in title
				? eq(subtitleTranslationJobs.movieId, title.movieId)
				: inArray(
						subtitleTranslationJobs.episodeId,
						db
							.select({ id: episodes.id })
							.from(episodes)
							.where(eq(episodes.seriesId, title.seriesId))
					);
		return db
			.select()
			.from(subtitleTranslationJobs)
			.where(
				and(
					owner,
					inArray(subtitleTranslationJobs.status, statuses),
					options.unnotified ? isNull(subtitleTranslationJobs.notifiedAt) : undefined
				)
			)
			.all();
	}

	markNotified(ids: string[]): void {
		if (!ids.length) return;
		db.update(subtitleTranslationJobs)
			.set({ notifiedAt: this.now().toISOString() })
			.where(inArray(subtitleTranslationJobs.id, ids))
			.run();
	}

	/** Other jobs stopped on the monthly budget since `since`. */
	budgetStopsSince(since: Date, exceptId: string): number {
		return db
			.select({ id: subtitleTranslationJobs.id })
			.from(subtitleTranslationJobs)
			.where(
				and(
					eq(subtitleTranslationJobs.status, 'needs_attention'),
					like(subtitleTranslationJobs.lastError, `${BUDGET_ATTENTION_PREFIX}%`),
					gte(subtitleTranslationJobs.completedAt, since.toISOString()),
					ne(subtitleTranslationJobs.id, exceptId)
				)
			)
			.all().length;
	}

	getJob(id: string): TranslationJob | null {
		return (
			db.select().from(subtitleTranslationJobs).where(eq(subtitleTranslationJobs.id, id)).get() ??
			null
		);
	}

	list(options: { statuses?: TranslationJobStatus[]; limit?: number } = {}): TranslationJob[] {
		const query = db.select().from(subtitleTranslationJobs);
		const filtered = options.statuses?.length
			? query.where(inArray(subtitleTranslationJobs.status, options.statuses))
			: query;
		return filtered
			.orderBy(desc(subtitleTranslationJobs.updatedAt))
			.limit(options.limit ?? 200)
			.all();
	}

	/** Active job for an item and requirement, if any (for the UI and the scheduler). */
	activeFor(owner: { movieId?: string; episodeId?: string }, requirementKey: string) {
		return (
			db
				.select()
				.from(subtitleTranslationJobs)
				.where(
					and(
						owner.movieId
							? eq(subtitleTranslationJobs.movieId, owner.movieId)
							: eq(subtitleTranslationJobs.episodeId, owner.episodeId!),
						eq(subtitleTranslationJobs.requirementKey, requirementKey),
						inArray(subtitleTranslationJobs.status, ACTIVE_STATUSES)
					)
				)
				.get() ?? null
		);
	}

	/**
	 * True when a job for the same item, requirement and source already ended
	 * as completed, failed or cancelled. The automatic task does not queue it
	 * again: a failure repeats and costs money, a cancel is the admin's choice,
	 * and a translation that is missing again was deleted on purpose.
	 */
	hasSettledJob(input: {
		movieId?: string | null;
		episodeId?: string | null;
		requirementKey: string;
		sourceHash: string;
	}): boolean {
		const row = db
			.select({ id: subtitleTranslationJobs.id })
			.from(subtitleTranslationJobs)
			.where(
				and(
					eq(subtitleTranslationJobs.dedupeKey, translationDedupeKey(input)),
					inArray(subtitleTranslationJobs.status, ['completed', 'failed', 'cancelled'])
				)
			)
			.get();
		return row !== undefined;
	}

	// --- Cache of finished model calls -------------------------------------

	getCachedCall(jobId: string, inputHash: string): CachedCall | null {
		const row = db
			.select({ output: subtitleTranslationBatches.output })
			.from(subtitleTranslationBatches)
			.where(
				and(
					eq(subtitleTranslationBatches.jobId, jobId),
					eq(subtitleTranslationBatches.inputHash, inputHash)
				)
			)
			.get();
		return row ? { output: row.output } : null;
	}

	saveCachedCall(
		jobId: string,
		inputHash: string,
		kind: string,
		output: unknown,
		usage: TokenUsage,
		costUsd: number | null
	): void {
		db.insert(subtitleTranslationBatches)
			.values({
				jobId,
				inputHash,
				kind,
				output,
				tokensIn: usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens,
				tokensOut: usage.outputTokens,
				costUsd,
				createdAt: this.now().toISOString()
			})
			.onConflictDoNothing()
			.run();
	}

	/** Money spent on a job's model calls, over all its attempts. Null when a call had no price. */
	jobSpendUsd(jobId: string): number | null {
		const row = db
			.select({
				total: sql<number | null>`sum(${subtitleTranslationBatches.costUsd})`,
				unpriced: sql<number>`sum(case when ${subtitleTranslationBatches.costUsd} is null then 1 else 0 end)`
			})
			.from(subtitleTranslationBatches)
			.where(eq(subtitleTranslationBatches.jobId, jobId))
			.get();
		if (!row || row.unpriced > 0) return row?.unpriced ? null : 0;
		return row.total ?? 0;
	}

	/**
	 * Money spent on model calls since the start of the current month (UTC):
	 * translation jobs plus "Compare models" tests (D7).
	 */
	monthSpendUsd(): number {
		const now = this.now();
		const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
		const jobs = db
			.select({ total: sql<number | null>`sum(${subtitleTranslationBatches.costUsd})` })
			.from(subtitleTranslationBatches)
			.where(gte(subtitleTranslationBatches.createdAt, monthStart))
			.get();
		const comparisons = db
			.select({ total: sql<number | null>`sum(${subtitleTranslationComparisons.costUsd})` })
			.from(subtitleTranslationComparisons)
			.where(gte(subtitleTranslationComparisons.createdAt, monthStart))
			.get();
		return (jobs?.total ?? 0) + (comparisons?.total ?? 0);
	}
}

export const subtitleTranslationJobService = new SubtitleTranslationJobService();

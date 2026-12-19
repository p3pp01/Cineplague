/**
 * Notifications for AI subtitle translations (plan § 11.7).
 *
 * One message per movie or series: when a job of a title ends and nothing of
 * that title is left queued or running, the jobs that ended since the last
 * message are summed up (translated, needing attention, skipped, cost) and
 * sent as `subtitle_translation_completed`, or `subtitle_translation_attention`
 * when any of them stopped. A job that stops on the monthly budget is
 * announced at once, once a month.
 *
 * A job enters one message only (`notified_at`); a retried job can enter a
 * new one. After a restart, titles left with unannounced jobs are swept once.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import {
	BUDGET_ATTENTION_PREFIX,
	FINISHED_STATUSES,
	subtitleTranslationJobService,
	type TranslationJob
} from './jobs.js';

const logger = createChildLogger({ module: 'SubtitleTranslation', logDomain: 'subtitles' });

/** Wait this long after a job ends before checking its title: the next job may start. */
const SETTLE_MS = 5_000;
/** After a start, look for titles a restart left unannounced. */
const SWEEP_DELAY_MS = 60_000;
/** Distinct errors listed in one message. */
const MAX_ERRORS = 3;

export type TranslationTitle = { movieId: string } | { seriesId: string };

export interface TranslationSummary {
	translated: number;
	attention: number;
	skipped: number;
	languages: string[];
	costUsd: number | null;
	errors: string[];
	/** Episodes to list: those needing attention, or else those translated. */
	episodeIds: string[];
}

/** What a set of ended jobs comes to; null when there is nothing to say. */
export function summarizeJobs(jobs: readonly TranslationJob[]): TranslationSummary | null {
	const completed = jobs.filter((j) => j.status === 'completed');
	const attention = jobs.filter((j) => j.status === 'needs_attention');
	const skipped = jobs.filter((j) => j.status === 'superseded');
	if (!completed.length && !attention.length) return null;
	const paid = jobs.filter((j) => j.costUsd !== null && j.costUsd !== undefined);
	const errors = [...new Set(attention.map((j) => j.lastError).filter((e): e is string => !!e))];
	const listed = attention.length ? attention : completed;
	return {
		translated: completed.length,
		attention: attention.length,
		skipped: skipped.length,
		languages: [...new Set([...completed, ...attention].map((j) => j.targetLanguage))].sort(),
		costUsd: paid.length ? paid.reduce((sum, j) => sum + (j.costUsd ?? 0), 0) : null,
		errors: errors.slice(0, MAX_ERRORS),
		episodeIds: listed.map((j) => j.episodeId).filter((id): id is string => !!id)
	};
}

function monthStart(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Seams for tests; the defaults are the real services. */
export interface TranslationNotifierDeps {
	jobs: Pick<
		typeof subtitleTranslationJobService,
		'events' | 'getJob' | 'titleJobs' | 'markNotified' | 'budgetStopsSince' | 'monthSpendUsd'
	>;
	/** The series an episode belongs to. */
	seriesOf: (episodeId: string) => Promise<string | null>;
	/** Titles with ended jobs not yet announced (for the sweep after a start). */
	pendingTitles: () => Promise<TranslationTitle[]>;
	monthlyBudgetUsd: () => number | null;
	publishSummary: (title: TranslationTitle, summary: TranslationSummary) => void;
	publishBudget: (params: { budgetUsd: number; spentUsd: number; languages: string[] }) => void;
	now: () => Date;
	settleMs: number;
	sweepDelayMs: number;
}

async function defaultDeps(): Promise<TranslationNotifierDeps> {
	const [{ db }, { episodes, subtitleTranslationJobs }, { and, eq, inArray, isNull }, events] =
		await Promise.all([
			import('#lib/server/db/index.js'),
			import('#lib/server/db/schema.js'),
			import('drizzle-orm'),
			import('#lib/server/notifications/core/app-events.js')
		]);
	const { getTranslationSettings } = await import('./settings.js');
	return {
		jobs: subtitleTranslationJobService,
		seriesOf: async (episodeId) =>
			db
				.select({ seriesId: episodes.seriesId })
				.from(episodes)
				.where(eq(episodes.id, episodeId))
				.get()?.seriesId ?? null,
		pendingTitles: async () => {
			const rows = db
				.select({
					movieId: subtitleTranslationJobs.movieId,
					seriesId: episodes.seriesId
				})
				.from(subtitleTranslationJobs)
				.leftJoin(episodes, eq(episodes.id, subtitleTranslationJobs.episodeId))
				.where(
					and(
						inArray(subtitleTranslationJobs.status, FINISHED_STATUSES),
						isNull(subtitleTranslationJobs.notifiedAt)
					)
				)
				.all();
			const seen = new Set<string>();
			const titles: TranslationTitle[] = [];
			for (const row of rows) {
				const title: TranslationTitle | null = row.movieId
					? { movieId: row.movieId }
					: row.seriesId
						? { seriesId: row.seriesId }
						: null;
				if (!title) continue;
				const key = titleKey(title);
				if (seen.has(key)) continue;
				seen.add(key);
				titles.push(title);
			}
			return titles;
		},
		monthlyBudgetUsd: () => getTranslationSettings().monthlyBudgetUsd,
		publishSummary: (title, summary) =>
			events.publishSubtitleTranslations({
				...('movieId' in title ? { movieId: title.movieId } : { seriesId: title.seriesId }),
				...summary
			}),
		publishBudget: (params) => events.publishTranslationBudgetReached(params),
		now: () => new Date(),
		settleMs: SETTLE_MS,
		sweepDelayMs: SWEEP_DELAY_MS
	};
}

function titleKey(title: TranslationTitle): string {
	return 'movieId' in title ? `movie:${title.movieId}` : `series:${title.seriesId}`;
}

export class TranslationNotifier implements BackgroundService {
	readonly name = 'SubtitleTranslationNotifier';
	private _status: ServiceStatus = 'pending';
	private _error: Error | undefined;
	private deps: TranslationNotifierDeps | null = null;
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private sweepTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly onFinished = (id: string) => {
		void this.handleFinished(id).catch((err: unknown) => {
			logger.warn(
				{ jobId: id, error: err instanceof Error ? err.message : String(err) },
				'[SubtitleTranslation] Could not prepare the notification'
			);
		});
	};

	constructor(private readonly overrides: Partial<TranslationNotifierDeps> = {}) {}

	get status(): ServiceStatus {
		return this._status;
	}

	get error(): Error | undefined {
		return this._error;
	}

	start(): void {
		if (this._status === 'ready' || this._status === 'starting') return;
		this._status = 'starting';
		setImmediate(() => {
			void this.init().catch((err: unknown) => {
				this._error = err instanceof Error ? err : new Error(String(err));
				this._status = 'error';
				logger.error({ err: this._error }, '[SubtitleTranslation] Notifier failed to start');
			});
		});
	}

	/** Start now and wait for it (tests). */
	async init(): Promise<void> {
		this.deps = { ...(await this.loadDefaults()), ...this.overrides };
		this.deps.jobs.events.on('finished', this.onFinished);
		this._status = 'ready';
		this.sweepTimer = setTimeout(() => void this.sweep(), this.deps.sweepDelayMs);
		this.sweepTimer.unref?.();
	}

	async stop(): Promise<void> {
		this.deps?.jobs.events.off('finished', this.onFinished);
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		if (this.sweepTimer) clearTimeout(this.sweepTimer);
		this.sweepTimer = null;
		this._status = 'pending';
	}

	private async loadDefaults(): Promise<TranslationNotifierDeps> {
		const needed: Array<keyof TranslationNotifierDeps> = [
			'jobs',
			'seriesOf',
			'pendingTitles',
			'monthlyBudgetUsd',
			'publishSummary',
			'publishBudget',
			'now',
			'settleMs',
			'sweepDelayMs'
		];
		if (needed.every((key) => this.overrides[key] !== undefined)) {
			return this.overrides as TranslationNotifierDeps;
		}
		return defaultDeps();
	}

	async handleFinished(id: string): Promise<void> {
		const deps = this.deps;
		if (!deps) return;
		const job = deps.jobs.getJob(id);
		if (!job) return;
		if (job.status === 'needs_attention' && job.lastError?.startsWith(BUDGET_ATTENTION_PREFIX)) {
			this.announceBudget(job);
		}
		const title: TranslationTitle | null = job.movieId
			? { movieId: job.movieId }
			: job.episodeId
				? await deps.seriesOf(job.episodeId).then((seriesId) => (seriesId ? { seriesId } : null))
				: null;
		if (title) this.schedule(title);
	}

	private announceBudget(job: TranslationJob): void {
		const deps = this.deps!;
		const now = deps.now();
		if (deps.jobs.budgetStopsSince(monthStart(now), job.id) > 0) return;
		const budgetUsd = deps.monthlyBudgetUsd();
		if (budgetUsd === null) return;
		deps.publishBudget({
			budgetUsd,
			spentUsd: deps.jobs.monthSpendUsd(),
			languages: [job.targetLanguage]
		});
	}

	private schedule(title: TranslationTitle): void {
		const deps = this.deps!;
		const key = titleKey(title);
		const existing = this.timers.get(key);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(() => {
			this.timers.delete(key);
			this.flush(title);
		}, deps.settleMs);
		timer.unref?.();
		this.timers.set(key, timer);
	}

	/** Announce a title's ended jobs if nothing of it is left to run. */
	flush(title: TranslationTitle): boolean {
		const deps = this.deps;
		if (!deps) return false;
		if (deps.jobs.titleJobs(title, ['queued', 'running']).length) return false;
		const ended = deps.jobs.titleJobs(title, FINISHED_STATUSES, { unnotified: true });
		if (!ended.length) return false;
		deps.jobs.markNotified(ended.map((j) => j.id));
		const summary = summarizeJobs(ended);
		if (!summary) return false;
		deps.publishSummary(title, summary);
		logger.info(
			{ ...title, translated: summary.translated, attention: summary.attention },
			'[SubtitleTranslation] Translations announced'
		);
		return true;
	}

	async sweep(): Promise<void> {
		const deps = this.deps;
		if (!deps) return;
		try {
			for (const title of await deps.pendingTitles()) this.flush(title);
		} catch (err) {
			logger.warn(
				{ error: err instanceof Error ? err.message : String(err) },
				'[SubtitleTranslation] Could not sweep unannounced translations'
			);
		}
	}
}

let instance: TranslationNotifier | null = null;

export function getTranslationNotifier(): TranslationNotifier {
	instance ??= new TranslationNotifier();
	return instance;
}

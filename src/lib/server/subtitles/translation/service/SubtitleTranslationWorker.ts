/**
 * Runs queued AI translation jobs, one at a time (plan § 11.2). A job is
 * mostly network wait, but the host is small and a job already sends up to
 * two batches at once, so one job at a time is enough.
 *
 * Cancel: the job is flagged and its pipeline aborted at once. Stop: running
 * jobs are aborted and queued again without losing an attempt; their finished
 * calls are cached, so the next start resumes them at no extra cost.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import {
	subtitleTranslationJobService,
	type SubtitleTranslationJobService,
	type TranslationJob,
	type TranslationJobCancelResult
} from './jobs.js';
import {
	runTranslationJob,
	TranslationShutdownError,
	type TranslationJobOutcome
} from './run-job.js';

const logger = createChildLogger({ module: 'SubtitleTranslationWorker', logDomain: 'subtitles' });

const DEFAULT_POLL_MS = 5_000;
/** A job still running after this long is stopped and retried later. */
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60_000;

export interface SubtitleTranslationWorkerDeps {
	service?: SubtitleTranslationJobService;
	run?: (job: TranslationJob, signal: AbortSignal) => Promise<TranslationJobOutcome>;
	pollMs?: number;
	jobTimeoutMs?: number;
}

export class SubtitleTranslationWorker implements BackgroundService {
	readonly name = 'SubtitleTranslationWorker';
	private _status: ServiceStatus = 'pending';
	private _error?: Error;
	private running = false;
	private current: { job: TranslationJob; controller: AbortController } | null = null;
	private wakeUp: (() => void) | null = null;
	private sleepTimer: ReturnType<typeof setTimeout> | null = null;
	private loopDone: Promise<void> | null = null;

	private readonly service: SubtitleTranslationJobService;
	private readonly run: (
		job: TranslationJob,
		signal: AbortSignal
	) => Promise<TranslationJobOutcome>;
	private readonly pollMs: number;
	private readonly jobTimeoutMs: number;
	private readonly onEnqueued = () => this.wake();

	constructor(deps: SubtitleTranslationWorkerDeps = {}) {
		this.service = deps.service ?? subtitleTranslationJobService;
		this.run = deps.run ?? ((job, signal) => runTranslationJob(job, { signal }));
		this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
		this.jobTimeoutMs = deps.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
	}

	get status(): ServiceStatus {
		return this._status;
	}

	get error(): Error | undefined {
		return this._error;
	}

	get activeJobId(): string | null {
		return this.current?.job.id ?? null;
	}

	start(): void {
		if (this.running) return;
		this._status = 'starting';
		try {
			const recovered = this.service.recoverInterrupted();
			if (recovered.requeued > 0 || recovered.needsAttention > 0) {
				logger.info(recovered, '[SubtitleTranslationWorker] Recovered interrupted translations');
			}
		} catch (err) {
			logger.error({ err }, '[SubtitleTranslationWorker] Could not recover interrupted jobs');
		}
		this.service.events.on('enqueued', this.onEnqueued);
		this.running = true;
		setImmediate(() => {
			this._status = 'ready';
			this.loopDone = this.loop().catch((err: unknown) => {
				this._error = err instanceof Error ? err : new Error(String(err));
				this._status = 'error';
				logger.error({ err: this._error }, '[SubtitleTranslationWorker] Loop failed');
			});
		});
	}

	async stop(): Promise<void> {
		this.running = false;
		this.service.events.off('enqueued', this.onEnqueued);
		this.current?.controller.abort(new TranslationShutdownError());
		this.wake();
		await this.loopDone;
		this._status = 'pending';
	}

	/** Cancel a job: a waiting one at once, a running one by aborting its calls. */
	cancel(jobId: string): TranslationJobCancelResult {
		const result = this.service.requestCancel(jobId);
		if (result === 'cancel_requested' && this.current?.job.id === jobId) {
			this.current.controller.abort(new Error('Cancelled'));
		}
		return result;
	}

	wake(): void {
		const resolve = this.wakeUp;
		this.wakeUp = null;
		if (this.sleepTimer) {
			clearTimeout(this.sleepTimer);
			this.sleepTimer = null;
		}
		resolve?.();
	}

	/** Claim and run one due job; false when none was due. Exposed for tests. */
	async runNext(): Promise<boolean> {
		const job = this.service.claimNext();
		if (!job) return false;
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(new Error('The translation took too long')),
			this.jobTimeoutMs
		);
		timer.unref?.();
		this.current = { job, controller };
		logger.info(
			{ jobId: job.id, movieId: job.movieId, episodeId: job.episodeId, attempt: job.attempt },
			'[SubtitleTranslationWorker] Starting translation'
		);
		try {
			const outcome = await this.run(job, controller.signal);
			logger.info({ jobId: job.id, outcome }, '[SubtitleTranslationWorker] Translation finished');
		} catch (err) {
			// runTranslationJob records its own failures; this is a bug guard.
			const message = err instanceof Error ? err.message : String(err);
			logger.error({ jobId: job.id, err }, '[SubtitleTranslationWorker] Translation crashed');
			try {
				if (controller.signal.reason instanceof TranslationShutdownError) {
					this.service.markInterrupted(job.id);
				} else {
					this.service.markFailedAttempt(job.id, message);
				}
			} catch {
				// Recovered at the next start.
			}
		} finally {
			clearTimeout(timer);
			this.current = null;
		}
		return true;
	}

	private async loop(): Promise<void> {
		while (this.running) {
			let ran = false;
			try {
				ran = await this.runNext();
			} catch (err) {
				logger.error({ err }, '[SubtitleTranslationWorker] Could not claim the next job; retrying');
			}
			if (!ran && this.running) await this.sleep(this.nextWakeDelay());
		}
	}

	private nextWakeDelay(): number {
		try {
			const due = this.service.nextDueAt();
			if (!due) return this.pollMs;
			// At least a second: a job that is due but waits for an earlier
			// episode (§ 8.4) must not turn this into a busy loop.
			return Math.min(this.pollMs, Math.max(due.getTime() - Date.now(), 1000));
		} catch {
			return this.pollMs;
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.wakeUp = resolve;
			this.sleepTimer = setTimeout(() => this.wake(), ms);
			this.sleepTimer.unref?.();
		});
	}
}

let instance: SubtitleTranslationWorker | null = null;

export function getSubtitleTranslationWorker(): SubtitleTranslationWorker {
	instance ??= new SubtitleTranslationWorker();
	return instance;
}

/**
 * Collects a running job's pipeline events into its live progress (phase,
 * counters, event log) and saves it, at most every `minIntervalMs` so a busy
 * job does not write on every event. Phase changes are saved at once.
 */

import {
	emptyTranslationProgress,
	TRANSLATION_PROGRESS_LOG_LIMIT,
	type TranslationJobProgress,
	type TranslationLogEntry,
	type TranslationPhase
} from '#lib/shared/subtitle-translation-progress.js';
import type { PipelineEvent } from '../pipeline.js';

/** Longest scene summary kept, in characters. */
const SCENE_SUMMARY_LIMIT = 600;

export class TranslationProgressRecorder {
	private state: TranslationJobProgress;
	private lastWrite = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly write: (progress: TranslationJobProgress) => void,
		private readonly now: () => Date = () => new Date(),
		private readonly minIntervalMs = 1500,
		initial?: TranslationJobProgress | null
	) {
		this.state = initial ?? emptyTranslationProgress(this.now().toISOString());
		this.save(true);
	}

	get progress(): TranslationJobProgress {
		return this.state;
	}

	phase(phase: TranslationPhase): void {
		if (this.state.phase === phase) return;
		const at = this.now().toISOString();
		this.state.phase = phase;
		this.state.phaseStartedAt = at;
		this.log({ at, type: 'phase', phase });
		this.save(true);
	}

	batches(done: number, total: number): void {
		this.state.batchesDone = done;
		this.state.batchesTotal = total;
		this.save();
	}

	event(event: PipelineEvent): void {
		const at = this.now().toISOString();
		switch (event.type) {
			case 'start':
				this.state.lines = event.lines;
				this.state.batchesTotal = event.batches;
				this.save();
				return;
			case 'phase':
				this.phase(event.phase);
				return;
			case 'call':
				this.state.calls++;
				break;
			case 'characters':
				this.state.calls++;
				this.state.characters = event.count;
				this.log({ at, type: 'characters', count: event.count, error: event.error });
				break;
			case 'retry':
				this.state.retries++;
				this.log({ at, type: 'retry', reason: event.reason, items: event.items });
				break;
			case 'split':
				this.state.splits++;
				this.log({ at, type: 'split', items: event.items });
				break;
			case 'refusal':
				this.state.refusals++;
				this.log({
					at,
					type: 'refusal',
					reason: event.reason,
					items: event.items,
					backend: event.backend
				});
				break;
			case 'failed':
				this.state.failedLines += event.ids.length;
				this.log({ at, type: 'failed', lines: event.ids.length, reason: event.reason });
				break;
			case 'shortened':
				this.state.calls += event.calls;
				this.log({ at, type: 'shortened', lines: event.lines, shortened: event.shortened });
				break;
			case 'reviewed':
				this.state.calls += event.calls;
				this.log({
					at,
					type: 'reviewed',
					batches: event.batches,
					lines: event.lines,
					corrections: event.corrections,
					failed: event.failed
				});
				break;
			case 'scene':
				this.state.sceneSummary = event.summary.slice(0, SCENE_SUMMARY_LIMIT);
				break;
		}
		this.save();
	}

	/** The translation of an earlier attempt is reused: only saving is left. */
	resumed(): void {
		this.log({ at: this.now().toISOString(), type: 'resumed' });
		this.save(true);
	}

	/** Notes for the hearing impaired removed from the source before translating. */
	hearingImpaired(entry: { changed: number; removed: number }): void {
		this.log({ at: this.now().toISOString(), type: 'hearingImpaired', ...entry });
		this.save(true);
	}

	/** Outcome of syncing a sidecar source to its video before translating. */
	sourceSync(entry: Omit<Extract<TranslationLogEntry, { type: 'sync' }>, 'at' | 'type'>): void {
		this.log({ at: this.now().toISOString(), type: 'sync', ...entry });
		this.save(true);
	}

	/** Write what is pending now (end of the job). */
	flush(): void {
		this.save(true);
	}

	private log(entry: TranslationLogEntry): void {
		const log = this.state.log;
		log.push(entry);
		if (log.length > TRANSLATION_PROGRESS_LOG_LIMIT) {
			log.splice(0, log.length - TRANSLATION_PROGRESS_LOG_LIMIT);
		}
	}

	private save(force = false): void {
		const elapsed = this.now().getTime() - this.lastWrite;
		if (force || elapsed >= this.minIntervalMs) {
			if (this.timer) clearTimeout(this.timer);
			this.timer = null;
			this.lastWrite = this.now().getTime();
			this.write(structuredClone(this.state));
			return;
		}
		// Too soon: write the latest state once the interval has passed.
		this.timer ??= setTimeout(() => {
			this.timer = null;
			this.save(true);
		}, this.minIntervalMs - elapsed);
		this.timer.unref?.();
	}
}

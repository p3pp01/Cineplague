/**
 * Live progress of an AI translation job: what it is doing, how far it got and
 * what went wrong on the way. Written by the worker while the job runs, kept
 * after it ends, read by the Activity page.
 */

export type TranslationPhase =
	| 'preparing'
	| 'sync'
	| 'characters'
	| 'dialogue'
	| 'shorten'
	| 'signs'
	| 'review'
	| 'summary'
	| 'saving'
	| 'finished';

export type TranslationLogEntry =
	| { at: string; type: 'phase'; phase: TranslationPhase }
	| { at: string; type: 'characters'; count: number; error?: string }
	| { at: string; type: 'retry'; reason: string; items: number }
	| { at: string; type: 'split'; items: number }
	| { at: string; type: 'refusal'; reason: string; items: number; backend: string }
	| { at: string; type: 'failed'; lines: number; reason: string }
	| { at: string; type: 'shortened'; lines: number; shortened: number }
	/** An earlier attempt's translation, saved again without new model calls. */
	| { at: string; type: 'resumed' }
	| {
			at: string;
			type: 'hearingImpaired';
			/** Source cues that lost a note, and cues dropped because nothing was left. */
			changed: number;
			removed: number;
	  }
	| {
			at: string;
			type: 'reviewed';
			/** Flagged batches sent to the reviewer, lines in them, corrections applied. */
			batches: number;
			lines: number;
			corrections: number;
			/** Review calls that failed or were refused (their batch stays as it was). */
			failed: number;
	  }
	| {
			at: string;
			type: 'sync';
			/** synced: re-timed; unchanged: no clearly better timing found; failed: error. */
			outcome: SourceSyncOutcome;
			offsetMs: number;
			reference?: 'audio' | 'embedded' | 'subtitle';
			error?: string;
	  };

export type SourceSyncOutcome = 'synced' | 'unchanged' | 'failed';

export interface TranslationJobProgress {
	phase: TranslationPhase;
	phaseStartedAt: string;
	/** Subtitle lines in the source file. */
	lines: number;
	batchesDone: number;
	batchesTotal: number;
	/** Model calls so far, the character pass included. */
	calls: number;
	retries: number;
	splits: number;
	refusals: number;
	/** Lines given up on so far (dialogue, signs and songs). */
	failedLines: number;
	/** Characters on the sheet; null until the character pass ran. */
	characters: number | null;
	/** Summary of the scene the dialogue reached, from the model. */
	sceneSummary: string | null;
	/** Oldest first, at most TRANSLATION_PROGRESS_LOG_LIMIT entries. */
	log: TranslationLogEntry[];
}

export const TRANSLATION_PROGRESS_LOG_LIMIT = 40;

export function emptyTranslationProgress(now: string): TranslationJobProgress {
	return {
		phase: 'preparing',
		phaseStartedAt: now,
		lines: 0,
		batchesDone: 0,
		batchesTotal: 0,
		calls: 0,
		retries: 0,
		splits: 0,
		refusals: 0,
		failedLines: 0,
		characters: null,
		sceneSummary: null,
		log: [{ at: now, type: 'phase', phase: 'preparing' }]
	};
}

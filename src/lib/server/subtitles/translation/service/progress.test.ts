import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranslationJobProgress } from '#lib/shared/subtitle-translation-progress.js';
import { TRANSLATION_PROGRESS_LOG_LIMIT } from '#lib/shared/subtitle-translation-progress.js';
import { TranslationProgressRecorder } from './progress.js';

describe('TranslationProgressRecorder', () => {
	let clock: number;
	const now = () => new Date(clock);

	beforeEach(() => {
		vi.useFakeTimers();
		clock = Date.parse('2026-12-19T12:00:00.000Z');
	});
	afterEach(() => vi.useRealTimers());

	it('counts the pipeline events and keeps the scene', () => {
		const writes: TranslationJobProgress[] = [];
		const recorder = new TranslationProgressRecorder((p) => writes.push(p), now, 0);
		recorder.event({ type: 'start', lines: 120, batches: 4 });
		recorder.event({ type: 'phase', phase: 'characters' });
		recorder.event({ type: 'characters', count: 5 });
		recorder.event({ type: 'phase', phase: 'dialogue' });
		recorder.event({ type: 'call', batchKind: 'dialogue', items: 30, attempt: 0, backend: 'm' });
		recorder.event({ type: 'retry', reason: 'invalid', items: 30 });
		recorder.event({ type: 'split', items: 30 });
		recorder.event({ type: 'refusal', reason: 'safety', items: 2, backend: 'm' });
		recorder.event({ type: 'failed', ids: ['a', 'b'], reason: 'refused' });
		recorder.event({ type: 'scene', summary: 'They meet at school.' });
		recorder.batches(1, 4);

		const last = writes.at(-1)!;
		expect(last).toMatchObject({
			phase: 'dialogue',
			lines: 120,
			batchesDone: 1,
			batchesTotal: 4,
			calls: 2,
			retries: 1,
			splits: 1,
			refusals: 1,
			failedLines: 2,
			characters: 5,
			sceneSummary: 'They meet at school.'
		});
		expect(last.log.map((e) => e.type)).toEqual([
			'phase',
			'phase',
			'characters',
			'phase',
			'retry',
			'split',
			'refusal',
			'failed'
		]);
	});

	it('writes at most once per interval, but phase changes at once', () => {
		const write = vi.fn();
		const recorder = new TranslationProgressRecorder(write, now, 1000);
		expect(write).toHaveBeenCalledTimes(1); // initial state
		clock += 100;
		recorder.batches(1, 10);
		recorder.batches(2, 10);
		expect(write).toHaveBeenCalledTimes(1);
		recorder.phase('dialogue');
		expect(write).toHaveBeenCalledTimes(2);
		clock += 100;
		recorder.batches(3, 10);
		expect(write).toHaveBeenCalledTimes(2);
		clock += 900;
		vi.advanceTimersByTime(900);
		expect(write).toHaveBeenCalledTimes(3);
		expect(write.mock.calls[2][0]).toMatchObject({ batchesDone: 3 });
	});

	it('keeps only the latest log entries', () => {
		const writes: TranslationJobProgress[] = [];
		const recorder = new TranslationProgressRecorder((p) => writes.push(p), now, 0);
		for (let i = 0; i < TRANSLATION_PROGRESS_LOG_LIMIT + 10; i++) {
			recorder.event({ type: 'split', items: i });
		}
		const log = writes.at(-1)!.log;
		expect(log).toHaveLength(TRANSLATION_PROGRESS_LOG_LIMIT);
		expect(log.at(-1)).toMatchObject({ type: 'split', items: TRANSLATION_PROGRESS_LOG_LIMIT + 9 });
	});
});

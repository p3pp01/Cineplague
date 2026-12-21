import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../../test/db-helper.js';
import { createEpisode, createMovie, createSeries } from '../../../../../test/fixtures/media.js';
import {
	episodes,
	movies,
	series,
	subtitleSearchState,
	subtitleTranslationBackends,
	subtitleTranslationBatches,
	subtitleTranslationJobs,
	translationMemory
} from '#lib/server/db/schema.js';
import type { BackendRequest, TranslationBackend } from '../backends/types.js';
import type { TranslateDocumentResult } from '../pipeline.js';
import { emptyUsage } from '../types.js';
import type { TranslationSourceCandidate } from './source.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { SubtitleTranslationJobService, TRANSLATION_RETRY_DELAYS_MS } = await import('./jobs.js');
const { withCallCache } = await import('./cached-backend.js');
const {
	rankSource,
	sourceLanguageOrder,
	accessibilityAllows,
	baseLanguage,
	isImageOnlySourceTrack
} = await import('./source.js');
const { addTranslationMarker, parseRequirementKey, runTranslationJob, TranslationShutdownError } =
	await import('./run-job.js');
const { castCharacters } = await import('./title-context.js');
const { isPartialTrack, sourceTracks } = await import('./embedded-source.js');
const { coverageOf, onlyAiCovers } = await import('./retranslate.js');
const { loadCharacters, saveCharacters, upsertCharacterByUser } = await import('./memory.js');
const { estimateTranslation, knownCostUsd } = await import('../estimate.js');
const { updateTranslationSettings } = await import('./settings.js');
const { SubtitleTranslationSupersededError } =
	await import('../../services/SubtitleDownloadService.js');
const { SubtitleTranslationWorker } = await import('./SubtitleTranslationWorker.js');
const { findAutoTranslationCandidates, runAutoTranslation } = await import('./auto.js');
const { subtitleTranslationJobService } = await import('./jobs.js');

let clock = new Date('2026-12-19T12:00:00.000Z');
const service = new SubtitleTranslationJobService(() => clock);

function addMovie(): string {
	const movie = createMovie({ tmdbId: Math.floor(Math.random() * 1e9) });
	testDb.db
		.insert(movies)
		.values(movie as typeof movies.$inferInsert)
		.run();
	return movie.id;
}

function enqueue(
	movieId: string,
	overrides: Partial<{
		hash: string;
		trigger: 'manual' | 'scheduled';
		replaceSubtitleId: string;
	}> = {}
) {
	return service.enqueue({
		movieId,
		requirementKey: 'it|regular|any',
		targetLanguage: 'it',
		isForced: false,
		isHearingImpaired: false,
		source: { kind: 'sidecar', subtitleId: 'sub-en', language: 'en', hash: overrides.hash ?? 'h1' },
		trigger: overrides.trigger ?? 'manual',
		replaceSubtitleId: overrides.replaceSubtitleId ?? null
	});
}

beforeEach(() => {
	clock = new Date('2026-12-19T12:00:00.000Z');
	testDb.db.delete(subtitleTranslationBatches).run();
	testDb.db.delete(subtitleTranslationJobs).run();
	testDb.db.delete(translationMemory).run();
	updateTranslationSettings({ maxCostPerJobUsd: null, monthlyBudgetUsd: null });
});

testDb.db
	.insert(subtitleTranslationBackends)
	.values({ id: 'b1', name: 'OpenAI', kind: 'openai', model: 'gpt-6.1-terra' })
	.run();

afterAll(() => destroyTestDb(testDb));

describe('SubtitleTranslationJobService', () => {
	it('keeps one active job per item, requirement and source', () => {
		const movieId = addMovie();
		const first = enqueue(movieId);
		expect(first.existing).toBe(false);
		expect(enqueue(movieId)).toEqual({ jobId: first.jobId, existing: true });
		// A different source is a different job.
		expect(enqueue(movieId, { hash: 'h2' }).existing).toBe(false);
	});

	it('claims manual jobs before scheduled ones', () => {
		const a = enqueue(addMovie(), { trigger: 'scheduled' });
		const b = enqueue(addMovie(), { trigger: 'manual' });
		expect(service.claimNext()?.id).toBe(b.jobId);
		expect(service.claimNext()?.id).toBe(a.jobId);
		expect(service.claimNext()).toBeNull();
	});

	it('retries with back-off, then needs attention', () => {
		const { jobId } = enqueue(addMovie());
		for (let attempt = 1; attempt <= 3; attempt++) {
			const claimed = service.claimNext();
			expect(claimed?.id).toBe(jobId);
			const next = service.markFailedAttempt(jobId, 'network down');
			if (attempt < 3) {
				expect(next).toBe('retry_scheduled');
				expect(service.claimNext()).toBeNull();
				clock = new Date(clock.getTime() + TRANSLATION_RETRY_DELAYS_MS[attempt - 1]);
			} else {
				expect(next).toBe('needs_attention');
			}
		}
		expect(service.getJob(jobId)?.status).toBe('needs_attention');
	});

	it('requeues running jobs after a restart and cancels flagged ones', () => {
		const a = enqueue(addMovie());
		const b = enqueue(addMovie());
		service.claimNext();
		service.claimNext();
		expect(service.requestCancel(b.jobId)).toBe('cancel_requested');
		expect(service.recoverInterrupted()).toEqual({ requeued: 1, needsAttention: 0 });
		expect(service.getJob(a.jobId)?.status).toBe('queued');
		expect(service.getJob(b.jobId)?.status).toBe('cancelled');
	});

	it('adds up spending per job and per month', () => {
		const { jobId } = enqueue(addMovie());
		service.saveCachedCall(jobId, 'a', 'call', {}, emptyUsage(), 0.01);
		service.saveCachedCall(jobId, 'b', 'call', {}, emptyUsage(), 0.02);
		expect(service.jobSpendUsd(jobId)).toBeCloseTo(0.03);
		expect(service.monthSpendUsd()).toBeCloseTo(0.03);
		service.saveCachedCall(jobId, 'c', 'call', {}, emptyUsage(), null);
		expect(service.jobSpendUsd(jobId)).toBeNull();
	});
});

describe('withCallCache', () => {
	function fakeBackend(answers: Array<{ data: unknown; refusal?: string }>) {
		let calls = 0;
		const backend: TranslationBackend = {
			config: { kind: 'openai', apiKey: 'x', model: 'gpt-6.1-terra' },
			async complete(_request: BackendRequest) {
				const answer = answers[Math.min(calls, answers.length - 1)];
				calls++;
				return {
					data: answer.data,
					text: JSON.stringify(answer.data),
					refusal: answer.refusal,
					finishReason: 'stop',
					servedBy: 'gpt-6.1-terra',
					usage: { ...emptyUsage(), inputTokens: 1000, outputTokens: 500 }
				};
			}
		};
		return { backend, calls: () => calls };
	}
	const request: BackendRequest = { system: 's', context: 'c', prompt: 'p', schema: {} };

	it('replays a usable answer without calling or paying again', async () => {
		const { jobId } = enqueue(addMovie());
		const fake = fakeBackend([{ data: { ok: 1 } }]);
		const first = await withCallCache(fake.backend, jobId, service).complete(request);
		const second = await withCallCache(fake.backend, jobId, service).complete(request);
		expect(fake.calls()).toBe(1);
		expect(second.data).toEqual(first.data);
		expect(second.usage.inputTokens).toBe(0);
		expect(service.jobSpendUsd(jobId)).toBeGreaterThan(0);
	});

	it('records but never replays refusals and broken answers', async () => {
		const { jobId } = enqueue(addMovie());
		const fake = fakeBackend([{ data: null, refusal: 'no' }, { data: { ok: 2 } }]);
		const cached = withCallCache(fake.backend, jobId, service);
		expect((await cached.complete(request)).refusal).toBe('no');
		expect((await cached.complete(request)).data).toEqual({ ok: 2 });
		expect(fake.calls()).toBe(2);
		const rows = testDb.db
			.select()
			.from(subtitleTranslationBatches)
			.where(eq(subtitleTranslationBatches.jobId, jobId))
			.all();
		expect(rows.map((r) => r.kind).sort()).toEqual(['call', 'call-unusable']);
	});
});

describe('source choice', () => {
	const requirement = { tag: 'it', variant: 'regular' as const, accessibility: 'any' as const };
	const base: Omit<TranslationSourceCandidate, 'path'> = {
		kind: 'sidecar',
		subtitleId: 'x',
		streamIndex: null,
		trackTitle: null,
		isDefault: false,
		language: 'en',
		format: 'srt',
		isForced: false,
		isHearingImpaired: false,
		wasSynced: false,
		syncOffset: 0,
		matchScore: null,
		isHashMatch: false,
		movieFileId: null
	};

	it('tells an image track in another language apart (PGS dialogue, not signs)', () => {
		const track = {
			index: 4,
			codec: 'hdmv_pgs_subtitle',
			kind: 'image' as const,
			language: 'en',
			forced: false,
			hearingImpaired: false,
			commentary: false,
			title: 'Dialogue'
		};
		expect(isImageOnlySourceTrack(track, requirement)).toBe(true);
		expect(isImageOnlySourceTrack({ ...track, title: 'Signs / Songs' }, requirement)).toBe(false);
		expect(isImageOnlySourceTrack({ ...track, kind: 'text', codec: 'ass' }, requirement)).toBe(
			false
		);
		expect(isImageOnlySourceTrack({ ...track, language: 'it' }, requirement)).toBe(false);
		expect(isImageOnlySourceTrack({ ...track, language: 'und' }, requirement)).toBe(false);
		expect(
			isImageOnlySourceTrack(track, { ...requirement, accessibility: 'require-hi' as const })
		).toBe(false);
		expect(isImageOnlySourceTrack(track, { ...requirement, variant: 'forced' as const })).toBe(
			false
		);
	});

	it('resolves the configured language order', () => {
		expect(sourceLanguageOrder(['en', 'original'], 'ja', 'it')).toEqual(['en', 'ja']);
		expect(sourceLanguageOrder(['original', 'en'], 'en', 'it')).toEqual(['en']);
		expect(sourceLanguageOrder(['it', 'en'], null, 'it-IT')).toEqual(['en']);
		expect(baseLanguage('pt-BR')).toBe('pt');
	});

	it('ranks language, then timing, accessibility, format and score', () => {
		const order = ['en', 'ja'];
		const rank = (c: Partial<typeof base>) => rankSource({ ...base, ...c }, requirement, order);
		const cases: Array<[string, Partial<typeof base>]> = [
			['ja-ass', { language: 'ja', format: 'ass' }],
			['en-srt', {}],
			['en-synced', { wasSynced: true }],
			['en-ass', { format: 'ass' }],
			['fr', { language: 'fr', wasSynced: true }]
		];
		const sorted = cases
			.map(([id, c]) => ({ id, rank: rank(c) }))
			.sort((a, b) => {
				for (let i = 0; i < a.rank.length; i++)
					if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
				return 0;
			})
			.map((c) => c.id);
		expect(sorted).toEqual(['en-synced', 'en-ass', 'en-srt', 'ja-ass', 'fr']);
	});

	it('puts a track inside the video before a sidecar whose timing was never checked', () => {
		const order = ['en'];
		const sidecar = rankSource({ ...base }, requirement, order);
		const embedded = (isDefault: boolean, streamIndex: number) =>
			rankSource(
				{
					...base,
					kind: 'embedded',
					subtitleId: `embedded:${streamIndex}`,
					streamIndex,
					format: 'ass',
					wasSynced: true,
					isHashMatch: true,
					isDefault
				},
				requirement,
				order
			);
		const ranked = [
			{ id: 'sidecar', rank: sidecar },
			{ id: 'track-3', rank: embedded(false, 3) },
			{ id: 'track-5-default', rank: embedded(true, 5) }
		]
			.sort((a, b) => {
				for (let i = 0; i < a.rank.length; i++)
					if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
				return 0;
			})
			.map((c) => c.id);
		expect(ranked).toEqual(['track-5-default', 'track-3', 'sidecar']);
	});

	it('does not take "Signs and Songs" or forced tracks as sources', () => {
		const track = (index: number, title: string, extra: Record<string, unknown> = {}) => ({
			index,
			codec: 'ass',
			kind: 'text' as const,
			language: 'en',
			forced: false,
			hearingImpaired: false,
			commentary: false,
			title,
			...extra
		});
		const tracks = [
			track(3, 'Full Subs(KAA/man)'),
			track(4, 'Signs and Songs(KAA/man)'),
			track(5, 'Full Subs (Tomo/Mabby)', { isDefault: true }),
			track(6, 'Signs & Songs'),
			track(7, 'English', { forced: true }),
			track(8, 'Commentary', { commentary: true }),
			track(9, 'PGS', { kind: 'image' as const, codec: 'hdmv_pgs_subtitle' })
		];
		expect(sourceTracks(tracks).map((t) => t.index)).toEqual([3, 5]);
		expect(isPartialTrack({ forced: false, title: 'Songs only' })).toBe(true);
		expect(isPartialTrack({ forced: false, title: 'Dialogue' })).toBe(false);
	});

	it('only accepts a matching source for strict HI requirements', () => {
		// Notes are removed before translating: an HI source serves a plain subtitle.
		expect(accessibilityAllows({ ...requirement, accessibility: 'exclude-hi' }, true)).toBe(true);
		expect(accessibilityAllows({ ...requirement, accessibility: 'require-hi' }, false)).toBe(false);
		expect(accessibilityAllows({ ...requirement, accessibility: 'any' }, true)).toBe(true);
	});
});

describe('helpers', () => {
	it('marks ASS files in Script Info and leaves SRT alone', () => {
		const ass = '[Script Info]\r\nTitle: x\r\n\r\n[Events]\r\n';
		const marked = addTranslationMarker(ass, 'ass', {
			sourceLanguage: 'en',
			jobId: 'j1',
			model: 'm'
		});
		expect(marked).toBe(
			'[Script Info]\r\n; Cinephage-AI-Translation: v1 source=en job=j1 model=m\r\nTitle: x\r\n\r\n[Events]\r\n'
		);
		expect(
			addTranslationMarker('1\n00:00:01,000 --> 00:00:02,000\nHi\n', 'srt', {
				sourceLanguage: 'en',
				jobId: 'j',
				model: 'm'
			})
		).toBe('1\n00:00:01,000 --> 00:00:02,000\nHi\n');
	});

	it('parses requirement keys', () => {
		expect(parseRequirementKey('it|regular|exclude-hi')).toEqual({
			tag: 'it',
			variant: 'regular',
			accessibility: 'exclude-hi'
		});
		expect(parseRequirementKey('it')).toBeNull();
	});

	it('takes character names from the TMDB cast', () => {
		expect(
			castCharacters({
				cast: [
					{ character: 'Nokotan (voice)', order: 0 },
					{ character: 'Koshi Torako / Torako', order: 1 },
					{ character: 'Himself', order: 2 },
					{ character: 'Nokotan', order: 3 }
				] as never,
				crew: []
			})
		).toEqual(['Nokotan', 'Koshi Torako', 'Torako']);
	});

	it('estimates from the unique text', () => {
		const srt =
			'1\n00:00:01,000 --> 00:00:02,000\nHello there.\n\n2\n00:00:03,000 --> 00:00:04,000\nHello there.\n';
		const estimate = estimateTranslation({
			text: srt,
			format: 'srt',
			options: { translateSigns: true, translateSongs: true },
			model: 'gpt-6.1-terra',
			kind: 'openai'
		});
		expect(estimate.units).toBe(2);
		expect(estimate.characters).toBeGreaterThan(0);
		expect(estimate.costUsd).not.toBeNull();
		expect(estimate.hasReviewer).toBe(false);
	});

	it('splits the estimate between translator and reviewer', () => {
		const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello there, how are you today?\n';
		const base = {
			text: srt,
			format: 'srt' as const,
			options: { translateSigns: true, translateSongs: true },
			model: 'gpt-6.1-terra',
			kind: 'openai' as const
		};
		const priced = estimateTranslation({ ...base, reviewer: { model: 'gemini-3.8-flash' } });
		expect(priced.translationCostUsd).toBeGreaterThan(0);
		expect(priced.reviewCostUsd).toBeGreaterThan(0);
		expect(priced.costUsd).toBeCloseTo(priced.translationCostUsd! + priced.reviewCostUsd!);

		const unpriced = estimateTranslation({ ...base, reviewer: { model: 'model-with-no-price' } });
		expect(unpriced).toMatchObject({ costUsd: null, reviewCostUsd: null, hasReviewer: true });
		expect(unpriced.translationCostUsd).toBeCloseTo(priced.translationCostUsd!);
		expect(knownCostUsd(unpriced)).toBeCloseTo(priced.translationCostUsd!);
		expect(knownCostUsd({ costUsd: null, translationCostUsd: null, reviewCostUsd: null })).toBe(
			null
		);
	});
});

describe('character memory', () => {
	it('keeps locked entries and counts occurrences', () => {
		const scope = { scopeType: 'series' as const, scopeId: 's1', targetLanguage: 'it' };
		upsertCharacterByUser(scope, { name: 'Torako', gender: 'female', aliases: [], note: 'user' });
		saveCharacters(scope, [
			{ name: 'Torako', gender: 'male', aliases: [], note: 'model' },
			{ name: 'Nokotan', gender: 'female', aliases: ['Noko'], note: '' }
		]);
		saveCharacters(scope, [{ name: 'Nokotan', gender: 'female', aliases: [], note: '' }]);
		const loaded = loadCharacters(scope);
		expect(loaded.find((c) => c.name === 'Torako')).toMatchObject({
			gender: 'female',
			locked: true
		});
		expect(loaded[0].name).toBe('Nokotan');
	});
});

describe('runTranslationJob', () => {
	const backendRow = {
		id: 'b1',
		name: 'OpenAI',
		kind: 'openai',
		enabled: true,
		priority: 1,
		baseUrl: null,
		apiKey: null,
		model: 'gpt-6.1-terra',
		settings: null,
		createdAt: '',
		updatedAt: ''
	};
	const ass =
		'[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n';
	const missing = {
		satisfied: false,
		missing: [{ tag: 'it', variant: 'regular' as const, accessibility: 'any' as const }],
		existing: []
	};
	const satisfied = { satisfied: true, missing: [], existing: [] };

	function result(ok = true): TranslateDocumentResult {
		return {
			ok,
			output: ok ? ass.replace('Hello', 'Ciao') : null,
			failure: ok ? undefined : 'Dialogue failed',
			failedDialogue: [],
			unitTranslations: [],
			styles: [],
			learnedTerms: [],
			characters: [{ name: 'Torako', gender: 'female', aliases: [], note: '' }],
			summaries: [],
			usage: emptyUsage(),
			costUsd: 0,
			servedBy: ['gpt-6.1-terra'],
			stats: {} as TranslateDocumentResult['stats'],
			durationMs: 1
		} as unknown as TranslateDocumentResult;
	}

	function deps(overrides: Record<string, unknown> = {}) {
		const saved: Array<{ content: string; input: unknown }> = [];
		const notified: unknown[] = [];
		const statuses = [missing, missing];
		return {
			saved,
			notified,
			deps: {
				jobs: service,
				backends: () => [backendRow] as never,
				reviewer: () => null,
				createBackend: () =>
					({ config: { kind: 'openai', apiKey: '', model: 'gpt-6.1-terra' } }) as never,
				loadSource: async () => ({
					candidate: {
						kind: 'sidecar' as const,
						subtitleId: 'sub-en',
						streamIndex: null,
						trackTitle: null,
						isDefault: false,
						language: 'en',
						format: 'ass' as const,
						isForced: false,
						isHearingImpaired: false,
						wasSynced: true,
						syncOffset: 120,
						matchScore: null,
						isHashMatch: false,
						movieFileId: null,
						path: '/x.en.ass'
					},
					text: ass,
					hash: 'h1'
				}),
				loadTitle: async () => ({
					title: { title: 'Nokotan' },
					originalLanguage: 'ja',
					scope: { scopeType: 'series' as const, scopeId: 'series-1' }
				}),
				subtitleStatus: async () => statuses.shift() ?? missing,
				save: async (content: Buffer, input: unknown) => {
					saved.push({ content: content.toString('utf8'), input });
					return { subtitleId: 'new-sub' } as never;
				},
				translate: async () => result(),
				coverage: () => ({ aiSubtitleIds: [], hasOther: false }),
				deleteSubtitle: async () => {},
				notifyLibrary: (scope: unknown) => notified.push(scope),
				...overrides
			}
		};
	}

	function claimed(trigger: 'manual' | 'scheduled' = 'manual') {
		enqueue(addMovie(), { trigger });
		return service.claimNext()!;
	}

	it('translates, marks and saves, then remembers the characters', async () => {
		const job = claimed();
		const { saved, notified, deps: d } = deps();
		expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
		expect(notified).toEqual([{ scopeType: 'series', scopeId: 'series-1' }]);
		expect(saved[0].content).toContain('; Cinephage-AI-Translation: v1 source=en');
		expect(saved[0].content).toContain('Ciao');
		expect(saved[0].input).toMatchObject({
			language: 'it',
			sourceSubtitleId: 'sub-en',
			sourceWasSynced: true,
			sourceSyncOffset: 120
		});
		const done = service.getJob(job.id)!;
		expect(done.status).toBe('completed');
		expect(done.resultSubtitleId).toBe('new-sub');
		expect(
			loadCharacters({ scopeType: 'series', scopeId: 'series-1', targetLanguage: 'it' }).map(
				(c) => c.name
			)
		).toEqual(['Torako']);
	});

	it('records phases, counters and the event log on the job', async () => {
		const job = claimed();
		const translate = async (input: {
			onEvent?: (e: unknown) => void;
			onProgress?: (done: number, total: number) => void;
		}) => {
			input.onEvent?.({ type: 'start', lines: 1, batches: 1 });
			input.onEvent?.({ type: 'phase', phase: 'characters' });
			input.onEvent?.({ type: 'characters', count: 1 });
			input.onEvent?.({ type: 'phase', phase: 'dialogue' });
			input.onEvent?.({ type: 'call', batchKind: 'dialogue', items: 1, attempt: 0, backend: 'm' });
			input.onEvent?.({ type: 'retry', reason: 'invalid', items: 1 });
			input.onEvent?.({ type: 'scene', summary: 'Torako arrives.' });
			input.onProgress?.(1, 1);
			return result();
		};
		const { deps: d } = deps({ translate });
		expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
		const detail = service.getJob(job.id)!.progressDetail!;
		expect(detail).toMatchObject({
			phase: 'finished',
			lines: 1,
			batchesDone: 1,
			batchesTotal: 1,
			calls: 2,
			retries: 1,
			characters: 1,
			sceneSummary: 'Torako arrives.'
		});
		const phases = detail.log.flatMap((e) => (e.type === 'phase' ? [e.phase] : []));
		expect(phases).toEqual(['preparing', 'characters', 'dialogue', 'saving', 'finished']);
	});

	it('puts a job stopped by a shutdown back in the queue without using up its attempt', async () => {
		const job = claimed();
		expect(job.attempt).toBe(1);
		const controller = new AbortController();
		// The client rejects with its own error once the signal aborts.
		const translate = (input: { signal: AbortSignal }) =>
			new Promise<TranslateDocumentResult>((_, reject) => {
				input.signal.addEventListener('abort', () => reject(new Error('Request was aborted.')));
				queueMicrotask(() => controller.abort(new TranslationShutdownError()));
			});
		const { deps: d } = deps({ translate });
		expect(await runTranslationJob(job, { signal: controller.signal, deps: d as never })).toBe(
			'interrupted'
		);
		const queued = service.getJob(job.id)!;
		expect(queued).toMatchObject({
			status: 'queued',
			attempt: 0,
			nextAttemptAt: null,
			lastError: 'Interrupted by a restart'
		});
		expect(service.claimNext()?.id).toBe(job.id);
	});

	it('still counts a timeout as a failed attempt', async () => {
		const job = claimed();
		const controller = new AbortController();
		const translate = (input: { signal: AbortSignal }) =>
			new Promise<TranslateDocumentResult>((_, reject) => {
				input.signal.addEventListener('abort', () => reject(new Error('Request was aborted.')));
				queueMicrotask(() => controller.abort(new Error('The translation took too long')));
			});
		const { deps: d } = deps({ translate });
		expect(await runTranslationJob(job, { signal: controller.signal, deps: d as never })).toBe(
			'retry_scheduled'
		);
		const waiting = service.getJob(job.id)!;
		expect(waiting.attempt).toBe(1);
		expect(waiting.nextAttemptAt).not.toBeNull();
		expect(service.claimNext()).toBeNull();
	});

	it('saves the kept translation on the next attempt without calling the model again', async () => {
		const job = claimed();
		let calls = 0;
		const translate = async () => {
			calls++;
			return result();
		};
		const failing = deps({
			translate,
			save: async () => {
				throw new Error('ENAMETOOLONG: name too long');
			}
		});
		expect(await runTranslationJob(job, { deps: failing.deps as never })).toBe('retry_scheduled');

		clock = new Date(clock.getTime() + 60 * 60_000);
		const retry = service.claimNext()!;
		expect(retry.id).toBe(job.id);
		const working = deps({ translate });
		expect(await runTranslationJob(retry, { deps: working.deps as never })).toBe('completed');
		expect(calls).toBe(1);
		expect(working.saved[0].content).toContain('Ciao');
		expect(working.saved[0].content).toContain('; Cinephage-AI-Translation: v1');
		const done = service.getJob(job.id)!;
		expect(done.progressDetail!.log).toContainEqual(expect.objectContaining({ type: 'resumed' }));
		// The kept file is not a model call: it costs nothing.
		expect(service.jobSpendUsd(job.id)).toBe(0);
	});

	describe('notes for the hearing impaired', () => {
		const hiAss =
			ass +
			'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,(door slams)\n' +
			'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,[Ko] Who is there?\n';

		function hiSource(flagged: boolean) {
			return {
				candidate: {
					kind: 'sidecar' as const,
					subtitleId: 'sub-en',
					streamIndex: null,
					trackTitle: null,
					isDefault: false,
					language: 'en',
					format: 'ass' as const,
					isForced: false,
					isHearingImpaired: flagged,
					wasSynced: true,
					syncOffset: 0,
					matchScore: null,
					isHashMatch: false,
					movieFileId: null,
					path: '/x.en.hi.ass'
				},
				text: hiAss,
				hash: 'h1'
			};
		}

		it('removes them from an HI source before translating a plain subtitle', async () => {
			const job = claimed();
			let translated = '';
			const { deps: d } = deps({
				loadSource: async () => hiSource(true),
				translate: async (input: { text: string }) => {
					translated = input.text;
					return result();
				}
			});
			expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
			expect(translated).not.toContain('door slams');
			expect(translated).toContain(',,Who is there?');
			expect(translated).toContain(',,Hello');
			const done = service.getJob(job.id)!;
			expect(done.result).toMatchObject({ hearingImpaired: { changed: 1, removed: 1 } });
			expect(done.progressDetail!.log).toContainEqual(
				expect.objectContaining({ type: 'hearingImpaired', changed: 1, removed: 1 })
			);
		});

		it('keeps them for an HI subtitle', async () => {
			const job = claimed();
			testDb.db
				.update(subtitleTranslationJobs)
				.set({ isHearingImpaired: true })
				.where(eq(subtitleTranslationJobs.id, job.id))
				.run();
			let translated = '';
			const { deps: d } = deps({
				loadSource: async () => hiSource(true),
				translate: async (input: { text: string }) => {
					translated = input.text;
					return result();
				}
			});
			await runTranslationJob({ ...job, isHearingImpaired: true }, { deps: d as never });
			expect(translated).toBe(hiAss);
			expect(service.getJob(job.id)!.result).toMatchObject({ hearingImpaired: null });
		});
	});

	describe('source timing', () => {
		const synced = ass.replace('0:00:01.00,0:00:02.00', '0:00:00.50,0:00:01.50');

		function unsyncedSource(text: string, hash: string, wasSynced: boolean) {
			return {
				candidate: {
					kind: 'sidecar' as const,
					subtitleId: 'sub-en',
					streamIndex: null,
					trackTitle: null,
					isDefault: false,
					language: 'en',
					format: 'ass' as const,
					isForced: false,
					isHearingImpaired: false,
					wasSynced,
					syncOffset: wasSynced ? -500 : 0,
					matchScore: null,
					isHashMatch: false,
					movieFileId: null,
					path: '/x.en.ass'
				},
				text,
				hash
			};
		}

		it('syncs a never-synced sidecar in place before translating it', async () => {
			const job = claimed();
			const other = enqueue(addMovie());
			let syncedOnDisk = false;
			const syncCalls: string[] = [];
			let translated = '';
			const { saved, deps: d } = deps({
				loadSource: async () =>
					syncedOnDisk ? unsyncedSource(synced, 'h2', true) : unsyncedSource(ass, 'h1', false),
				syncSource: async (id: string) => {
					syncCalls.push(id);
					syncedOnDisk = true;
					return { success: true, offsetMs: -500, referenceSource: 'embedded' };
				},
				translate: async (input: { text: string }) => {
					translated = input.text;
					return result();
				}
			});
			expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
			expect(syncCalls).toEqual(['sub-en']);
			expect(translated).toBe(synced);
			expect(saved[0].input).toMatchObject({ sourceWasSynced: true, sourceSyncOffset: -500 });
			const done = service.getJob(job.id)!;
			expect(done.result).toMatchObject({
				sourceSync: { outcome: 'synced', offsetMs: -500, reference: 'embedded' }
			});
			const log = done.progressDetail!.log;
			expect(log).toContainEqual(
				expect.objectContaining({ type: 'sync', outcome: 'synced', offsetMs: -500 })
			);
			expect(log.flatMap((e) => (e.type === 'phase' ? [e.phase] : []))).toContain('sync');
			// The other job reading the same file follows its new text instead of being superseded.
			expect(service.getJob(other.jobId)!.sourceHash).toBe('h2');
		});

		it('translates the file as it is when the sync is not sure', async () => {
			const job = claimed();
			let loads = 0;
			let translated = '';
			const { deps: d } = deps({
				loadSource: async () => {
					loads++;
					return unsyncedSource(ass, 'h1', false);
				},
				syncSource: async () => ({ success: true, offsetMs: 0, unchanged: true }),
				translate: async (input: { text: string }) => {
					translated = input.text;
					return result();
				}
			});
			expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
			expect(loads).toBe(1);
			expect(translated).toBe(ass);
			expect(service.getJob(job.id)!.result).toMatchObject({
				sourceSync: { outcome: 'unchanged', offsetMs: 0 }
			});
		});

		it('goes on when the sync fails', async () => {
			const job = claimed();
			const { deps: d } = deps({
				loadSource: async () => unsyncedSource(ass, 'h1', false),
				syncSource: async () => {
					throw new Error('ffmpeg missing');
				}
			});
			expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
			const done = service.getJob(job.id)!;
			expect(done.result).toMatchObject({ sourceSync: { outcome: 'failed' } });
			expect(done.progressDetail!.log).toContainEqual(
				expect.objectContaining({ type: 'sync', outcome: 'failed', error: 'ffmpeg missing' })
			);
		});

		it('leaves alone a sidecar that was already synced', async () => {
			const job = claimed();
			let calls = 0;
			const { deps: d } = deps({
				syncSource: async () => {
					calls++;
					return { success: true, offsetMs: 0 };
				}
			});
			expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
			expect(calls).toBe(0);
			expect(service.getJob(job.id)!.result).toMatchObject({ sourceSync: null });
		});
	});

	it('keeps the previous attempt log on a retry', async () => {
		const job = claimed();
		const { deps: d } = deps({
			translate: async () => {
				throw new Error('network down');
			}
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('retry_scheduled');
		const again = service.getJob(job.id)!;
		const { deps: d2 } = deps();
		expect(await runTranslationJob(again, { deps: d2 as never })).toBe('completed');
		const phases = service
			.getJob(job.id)!
			.progressDetail!.log.flatMap((e) => (e.type === 'phase' ? [e.phase] : []));
		expect(phases.filter((p) => p === 'preparing')).toHaveLength(2);
	});

	it('ends superseded when the subtitle is no longer missing', async () => {
		const job = claimed();
		const translate = vi.fn();
		const { deps: d } = deps({ subtitleStatus: async () => satisfied, translate });
		expect(await runTranslationJob(job, { deps: d as never })).toBe('superseded');
		expect(translate).not.toHaveBeenCalled();
	});

	it('ends superseded when a real subtitle arrived during the translation', async () => {
		const job = claimed();
		const statuses = [missing, satisfied];
		const { saved, deps: d } = deps({ subtitleStatus: async () => statuses.shift() });
		expect(await runTranslationJob(job, { deps: d as never })).toBe('superseded');
		expect(saved).toHaveLength(0);
	});

	it('ends superseded when the save finds a real subtitle in place', async () => {
		const job = claimed();
		const { deps: d } = deps({
			save: async () => {
				throw new SubtitleTranslationSupersededError('A subtitle not made by AI is there');
			}
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('superseded');
	});

	it('retranslates a requirement only an AI subtitle covers, replacing it', async () => {
		enqueue(addMovie(), { replaceSubtitleId: 'ai-old' });
		const job = service.claimNext()!;
		const deleteSubtitle = vi.fn(async () => {});
		const { saved, deps: d } = deps({
			subtitleStatus: async () => satisfied,
			coverage: () => ({ aiSubtitleIds: ['ai-old'], hasOther: false }),
			save: async (content: Buffer, input: unknown) => {
				saved.push({ content: content.toString('utf8'), input });
				return { subtitleId: 'new-sub', replacedSubtitleId: 'ai-old' } as never;
			},
			deleteSubtitle
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
		expect(saved).toHaveLength(1);
		expect(deleteSubtitle).not.toHaveBeenCalled();
	});

	it('removes the replaced AI subtitle when the new one has another name', async () => {
		enqueue(addMovie(), { replaceSubtitleId: 'ai-old' });
		const job = service.claimNext()!;
		const deleteSubtitle = vi.fn(async () => {});
		const { deps: d } = deps({
			subtitleStatus: async () => satisfied,
			coverage: () => ({ aiSubtitleIds: ['ai-old'], hasOther: false }),
			deleteSubtitle
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('completed');
		expect(deleteSubtitle).toHaveBeenCalledWith('ai-old');
	});

	it('does not retranslate once a subtitle not from AI covers the language', async () => {
		enqueue(addMovie(), { replaceSubtitleId: 'ai-old' });
		const job = service.claimNext()!;
		const translate = vi.fn();
		const { deps: d } = deps({
			subtitleStatus: async () => satisfied,
			coverage: () => ({ aiSubtitleIds: ['ai-old'], hasOther: true }),
			translate
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('superseded');
		expect(translate).not.toHaveBeenCalled();
	});

	it('does not retranslate when the AI subtitle to replace is gone', async () => {
		enqueue(addMovie(), { replaceSubtitleId: 'ai-old' });
		const job = service.claimNext()!;
		const { saved, deps: d } = deps({
			subtitleStatus: async () => satisfied,
			coverage: () => ({ aiSubtitleIds: ['ai-other'], hasOther: false })
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('superseded');
		expect(saved).toHaveLength(0);
	});

	it('stops a scheduled job over the per-job cap, but not a manual one', async () => {
		updateTranslationSettings({ maxCostPerJobUsd: 0 });
		const scheduled = claimed('scheduled');
		expect(await runTranslationJob(scheduled, { deps: deps().deps as never })).toBe(
			'needs_attention'
		);
		expect(service.getJob(scheduled.id)?.lastError).toMatch(/per-job cap/);
		const manual = claimed('manual');
		expect(await runTranslationJob(manual, { deps: deps().deps as never })).toBe('completed');
	});

	it('stops a scheduled job when no monthly budget is set, but not a manual one', async () => {
		const scheduled = claimed('scheduled');
		expect(await runTranslationJob(scheduled, { deps: deps().deps as never })).toBe(
			'needs_attention'
		);
		expect(service.getJob(scheduled.id)?.lastError).toMatch(/needs a monthly budget/);
		const manual = claimed('manual');
		expect(await runTranslationJob(manual, { deps: deps().deps as never })).toBe('completed');

		updateTranslationSettings({ monthlyBudgetUsd: 100 });
		const budgeted = claimed('scheduled');
		expect(await runTranslationJob(budgeted, { deps: deps().deps as never })).toBe('completed');
	});

	it('stops any job over the monthly budget', async () => {
		updateTranslationSettings({ monthlyBudgetUsd: 0 });
		const job = claimed('manual');
		expect(await runTranslationJob(job, { deps: deps().deps as never })).toBe('needs_attention');
		expect(service.getJob(job.id)?.lastError).toMatch(/budget/);
	});

	it('still checks the monthly budget when the reviewer has no price', async () => {
		updateTranslationSettings({ monthlyBudgetUsd: 0 });
		const job = claimed('manual');
		const { deps: d } = deps({
			reviewer: () => ({ ...backendRow, id: 'r1', model: 'model-with-no-price' })
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('needs_attention');
		expect(service.getJob(job.id)?.lastError).toMatch(/budget.*this job at least \$/);
	});

	it('needs attention when dialogue could not be translated', async () => {
		const job = claimed();
		const { saved, deps: d } = deps({ translate: async () => result(false) });
		expect(await runTranslationJob(job, { deps: d as never })).toBe('needs_attention');
		expect(saved).toHaveLength(0);
	});

	it('schedules a retry when a call fails', async () => {
		const job = claimed();
		const { deps: d } = deps({
			translate: async () => {
				throw new Error('ECONNRESET');
			}
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('retry_scheduled');
		expect(service.getJob(job.id)).toMatchObject({ status: 'queued', lastError: 'ECONNRESET' });
	});

	it('ends cancelled when the user cancels during the run', async () => {
		const job = claimed();
		const { deps: d } = deps({
			translate: async () => {
				service.requestCancel(job.id);
				return result();
			}
		});
		expect(await runTranslationJob(job, { deps: d as never })).toBe('cancelled');
		expect(service.getJob(job.id)?.status).toBe('cancelled');
	});

	it('needs attention without a backend', async () => {
		const job = claimed();
		const { deps: d } = deps({ backends: () => [] });
		expect(await runTranslationJob(job, { deps: d as never })).toBe('needs_attention');
	});
});

describe('retranslation', () => {
	const requirement = { tag: 'it', variant: 'regular' as const, accessibility: 'any' as const };
	const row = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		language: 'it',
		isForced: false,
		isHearingImpaired: false,
		format: 'srt',
		origin: 'ai_translation' as string | null,
		...extra
	});

	it('tells AI subtitles from the others and ignores embedded or other languages', () => {
		const coverage = coverageOf(
			[
				row('ai-1'),
				row('emb', { format: 'embedded', origin: null }),
				row('en', { language: 'en', origin: null })
			],
			requirement
		);
		expect(coverage).toEqual({ aiSubtitleIds: ['ai-1'], hasOther: false });
		expect(onlyAiCovers(coverage)).toBe(true);
		const mixed = coverageOf([row('ai-1'), row('real', { origin: null })], requirement);
		expect(mixed).toEqual({ aiSubtitleIds: ['ai-1'], hasOther: true });
		expect(onlyAiCovers(mixed)).toBe(false);
		expect(onlyAiCovers(coverageOf([], requirement))).toBe(false);
	});

	it('stores the AI subtitle a job replaces', () => {
		const { jobId } = enqueue(addMovie(), { replaceSubtitleId: 'ai-old' });
		expect(service.getJob(jobId)!.replaceSubtitleId).toBe('ai-old');
	});
});

describe('SubtitleTranslationWorker', () => {
	it('runs due jobs one at a time and passes an abort signal', async () => {
		enqueue(addMovie());
		enqueue(addMovie());
		const seen: string[] = [];
		const worker = new SubtitleTranslationWorker({
			service,
			run: async (job, signal) => {
				expect(signal.aborted).toBe(false);
				seen.push(job.id);
				service.markCompleted(job.id, {
					resultSubtitleId: 'x',
					costUsd: 0,
					usage: emptyUsage(),
					result: {}
				});
				return 'completed';
			}
		});
		expect(await worker.runNext()).toBe(true);
		expect(await worker.runNext()).toBe(true);
		expect(await worker.runNext()).toBe(false);
		expect(seen).toHaveLength(2);
	});

	it('aborts the running job on cancel', async () => {
		const { jobId } = enqueue(addMovie());
		let aborted = false;
		const worker = new SubtitleTranslationWorker({
			service,
			run: (job, signal) =>
				new Promise((resolve) => {
					signal.addEventListener('abort', () => {
						aborted = true;
						service.markCancelled(job.id);
						resolve('cancelled');
					});
					queueMicrotask(() => worker.cancel(jobId));
				})
		});
		await worker.runNext();
		expect(aborted).toBe(true);
		expect(service.getJob(jobId)?.status).toBe('cancelled');
	});

	it('queues the running job again on stop, with its attempt given back', async () => {
		const { jobId } = enqueue(addMovie());
		const worker = new SubtitleTranslationWorker({
			service,
			run: (_job, signal) =>
				new Promise((_, reject) => {
					signal.addEventListener('abort', () => reject(new Error('Request was aborted.')));
					queueMicrotask(() => void worker.stop());
				})
		});
		await worker.runNext();
		expect(service.getJob(jobId)).toMatchObject({
			status: 'queued',
			attempt: 0,
			nextAttemptAt: null
		});
	});
});

describe('automatic translation', () => {
	function movieWithFile(title: string, overrides: Partial<typeof movies.$inferInsert> = {}) {
		const movie = createMovie({ tmdbId: Math.floor(Math.random() * 1e9), title });
		testDb.db
			.insert(movies)
			.values({ ...(movie as typeof movies.$inferInsert), hasFile: true, ...overrides })
			.run();
		return movie.id;
	}

	function failed(ownerType: 'movie' | 'episode', ownerId: string, key: string, attempts: number) {
		testDb.db
			.insert(subtitleSearchState)
			.values({ ownerType, ownerId, requirementKey: key, failedAttempts: attempts })
			.run();
	}

	beforeEach(() => {
		testDb.db.delete(subtitleSearchState).run();
		updateTranslationSettings({
			autoEnabled: true,
			autoAfterFailedSearches: 1,
			monthlyBudgetUsd: 100
		});
	});

	it('picks what the providers failed to find, in watching order', () => {
		const zeta = movieWithFile('Zeta');
		const alpha = movieWithFile('Alpha');
		const noFile = movieWithFile('No File', { hasFile: false });
		failed('movie', zeta, 'it|regular|any', 2);
		failed('movie', zeta, 'en|regular|any', 0);
		failed('movie', alpha, 'it|regular|any', 3);
		failed('movie', noFile, 'it|regular|any', 5);

		const show = createSeries({ title: 'Show' });
		testDb.db
			.insert(series)
			.values(show as typeof series.$inferInsert)
			.run();
		const ep = (episodeNumber: number, overrides: Record<string, unknown> = {}) => {
			const row = createEpisode({ seriesId: show.id, episodeNumber, hasFile: true, ...overrides });
			testDb.db
				.insert(episodes)
				.values(row as typeof episodes.$inferInsert)
				.run();
			failed('episode', row.id, 'it|regular|any', 1);
			return row.id;
		};
		const e2 = ep(2);
		const e1 = ep(1);
		ep(3, { wantsSubtitlesOverride: false });

		const picked = findAutoTranslationCandidates({ minFailedAttempts: 1, providersEnabled: true });
		expect(picked).toEqual([
			{ owner: { movieId: alpha }, requirementKeys: ['it|regular|any'] },
			{ owner: { movieId: zeta }, requirementKeys: ['it|regular|any'] },
			{ owner: { episodeId: e1 }, requirementKeys: ['it|regular|any'] },
			{ owner: { episodeId: e2 }, requirementKeys: ['it|regular|any'] }
		]);

		// Without any enabled provider, every wanted item counts.
		const all = findAutoTranslationCandidates({ minFailedAttempts: 1, providersEnabled: false });
		const owners = all.map((c) => c.owner);
		expect(owners).toEqual(
			expect.arrayContaining([{ movieId: alpha }, { movieId: zeta }, { episodeId: e1 }])
		);
		expect(owners).not.toContainEqual({ movieId: noFile });
		expect(all.every((c) => c.requirementKeys === undefined)).toBe(true);
	});

	it('does nothing when off, without a monthly budget or over it', async () => {
		const providersEnabled = async () => true;
		updateTranslationSettings({ autoEnabled: false });
		expect((await runAutoTranslation({ providersEnabled })).skipped).toBe('disabled');

		const movieId = movieWithFile('No Budget');
		failed('movie', movieId, 'it|regular|any', 1);
		const plan = vi.fn(async () => []);
		updateTranslationSettings({ autoEnabled: true, monthlyBudgetUsd: null });
		const noBudget = await runAutoTranslation({ providersEnabled, plan });
		expect(noBudget.skipped).toBe('no_budget');
		expect(noBudget.candidates).toBe(0);
		expect(plan).not.toHaveBeenCalled();

		updateTranslationSettings({ autoEnabled: true, monthlyBudgetUsd: 0.01 });
		const { jobId } = enqueue(addMovie());
		service.saveCachedCall(jobId, 'a', 'call', {}, emptyUsage(), 0.02);
		expect((await runAutoTranslation({ providersEnabled })).skipped).toBe('budget_reached');
	});

	it('queues in order and skips settled, active and untranslatable items', async () => {
		const first = movieWithFile('Aaa');
		const second = movieWithFile('Bbb');
		failed('movie', first, 'it|regular|any', 1);
		failed('movie', first, 'de|regular|any', 1);
		failed('movie', second, 'it|regular|any', 1);
		failed('movie', second, 'fr|regular|any', 1);

		// The same source for `second` was translated before and then cancelled.
		const earlier = enqueue(second, { hash: 'hash-second' });
		subtitleTranslationJobService.requestCancel(earlier.jobId);

		const item = (movieId: string, tag: string, extra: Record<string, unknown> = {}) =>
			({
				movieId,
				requirement: { tag },
				requirementKey: `${tag}|regular|any`,
				source: {
					movieFileId: null,
					subtitleId: 'sub-en',
					language: 'en',
					isHearingImpaired: false
				},
				alternatives: [],
				estimate: { costUsd: 0.05 },
				loaded: { hash: `hash-${movieId === first ? 'first' : 'second'}` },
				...extra
			}) as never;
		const plan = vi.fn(async (owner: { movieId: string } | { episodeId: string }) =>
			'movieId' in owner && owner.movieId === first
				? [item(first, 'it'), item(first, 'de', { skip: 'no_source' })]
				: [item(second, 'it'), item(second, 'fr', { skip: 'already_active' })]
		);

		const result = await runAutoTranslation({ providersEnabled: async () => true, plan });
		expect(result).toMatchObject({
			candidates: 2,
			queued: 1,
			alreadyQueued: 1,
			settled: 1,
			notTranslatable: 1,
			errors: 0
		});
		expect(plan).toHaveBeenCalledWith(
			{ movieId: first },
			{ onlyRequirementKeys: expect.arrayContaining(['it|regular|any', 'de|regular|any']) }
		);
		const queued = testDb.db
			.select()
			.from(subtitleTranslationJobs)
			.where(eq(subtitleTranslationJobs.movieId, first))
			.all();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ trigger: 'scheduled', priority: 0, status: 'queued' });
	});
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDatabase } from '../../../../../test/db-helper.js';
import {
	subtitleTranslationBatches,
	subtitleTranslationComparisons,
	subtitleTranslationJobs
} from '#lib/server/db/schema.js';
import {
	suggestJudges,
	type ComparisonModel,
	type ComparisonSettings
} from '#lib/shared/subtitle-translation-compare.js';
import type { BackendRequest, BackendResult, TranslationBackend } from '../backends/types.js';
import { parseSubtitleDocument } from '../document.js';
import type { TranslateDocumentInput, TranslateDocumentResult } from '../pipeline.js';
import { emptyUsage, type TitleContext } from '../types.js';
import type { LoadedTranslationSource } from '../service/source.js';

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

const scoring = await import('./scoring.js');
const { parseJudgeAnswer, judgeBatchPrompt, judgeSystemPrompt } = await import('./judge.js');
const { spendingCap } = await import('./setup.js');
const { ComparisonStore } = await import('./store.js');
const { runComparison, SubtitleComparisonRunner } = await import('./runner.js');
const { SubtitleTranslationJobService } = await import('../service/jobs.js');

const SRT = [
	'1\n00:00:01,000 --> 00:00:03,000\nWhere are you going tonight?',
	'2\n00:00:04,000 --> 00:00:06,000\nI have to see my brother first.',
	'3\n00:00:07,000 --> 00:00:09,000\nThen come back before the rain starts.',
	'4\n00:00:10,000 --> 00:00:12,000\nI promise I will not be late.',
	'5\n00:00:13,000 --> 00:00:15,000\nYou always say that, every single time.',
	'6\n00:00:16,000 --> 00:00:18,000\nThis time it is different, trust me.'
].join('\n\n');

const SRT_IT = [
	'1\n00:00:01,000 --> 00:00:03,000\nDove vai stasera?',
	'2\n00:00:04,000 --> 00:00:06,000\nPrima devo vedere mio fratello.',
	'3\n00:00:07,000 --> 00:00:09,000\nAllora torna prima che inizi a piovere.',
	'4\n00:00:10,000 --> 00:00:12,000\nPrometto che non farò tardi.',
	'5\n00:00:13,000 --> 00:00:15,000\nLo dici sempre, ogni singola volta.',
	'6\n00:00:16,000 --> 00:00:18,000\nStavolta è diverso, fidati.'
].join('\n\n');

describe('compare scoring', () => {
	it('scores identical text 100 and unrelated text low with chrF', () => {
		expect(scoring.chrF('Dove vai stasera?', 'Dove vai stasera?')).toBeCloseTo(100);
		expect(scoring.chrF('xyz qwk', 'Dove vai stasera?')).toBeLessThan(10);
		expect(scoring.chrF('', 'qualcosa')).toBe(0);
	});

	it('finds structure changes outside the text', () => {
		const source = scoring.parseClassified(SRT, 'srt');
		expect(scoring.structureProblems(source, SRT_IT)).toEqual([]);
		const shifted = SRT_IT.replace('00:00:04,000', '00:00:04,500');
		expect(scoring.structureProblems(source, shifted)).toEqual(['unit u2: timing/style changed']);
		const short = SRT_IT.split('\n\n').slice(0, 5).join('\n\n');
		expect(scoring.structureProblems(source, short)[0]).toMatch(/unit count 5 != 6/);
	});

	it('aligns the human reference by time overlap', () => {
		const lines = scoring.referenceLines(scoring.parseClassified(SRT_IT, 'srt'));
		expect(scoring.referenceFor(lines, 4000, 6000, true)).toBe('Prima devo vedere mio fratello.');
		expect(scoring.referenceFor(lines, 30_000, 31_000, true)).toBe('');
	});

	it('picks the same judged lines for the same seed, in time order, with context', () => {
		const units = scoring.comparedUnits(scoring.parseClassified(SRT, 'srt'));
		const a = scoring.pickJudgeLines(units, { dialogue: 3, signs: 2 }, scoring.seededRandom(7));
		const b = scoring.pickJudgeLines(units, { dialogue: 3, signs: 2 }, scoring.seededRandom(7));
		expect(a.map((p) => p.unit.id)).toEqual(b.map((p) => p.unit.id));
		expect(a).toHaveLength(3);
		const starts = a.map((p) => p.unit.startMs);
		expect(starts).toEqual([...starts].sort((x, y) => x - y));
		const last = a[a.length - 1];
		const index = units.findIndex((u) => u.id === last.unit.id);
		expect(last.context).toEqual(units.slice(Math.max(0, index - 3), index).map((u) => u.source));
	});

	it('sums runs and judge scores per contestant', () => {
		const summary = scoring.summarizeComparison(
			['c1', 'c2'],
			['j1'],
			[
				{
					contestant: 'c1',
					title: 't1',
					ok: true,
					failure: null,
					error: null,
					structure: [],
					chrF: 60,
					costUsd: 0.1,
					durationMs: 10_000,
					stats: null,
					outputId: 'o1'
				},
				{
					contestant: 'c2',
					title: 't1',
					ok: false,
					failure: 'x',
					error: null,
					structure: ['unit 1: timing/style changed'],
					chrF: 40,
					costUsd: 0.3,
					durationMs: 20_000,
					stats: null,
					outputId: 'o2'
				}
			],
			[
				{
					id: 't1-1',
					title: 't1',
					role: 'dialogue',
					source: 'Hi there',
					context: [],
					reference: 'Ciao',
					candidates: [
						{
							contestant: 'c1',
							label: 'A',
							text: 'Ciao',
							scores: { j1: { accuracy: 5, fluency: 4, error: 'none', note: '' } }
						},
						{
							contestant: 'c2',
							label: 'B',
							text: 'Salve là',
							scores: { j1: { accuracy: 2, fluency: 3, error: 'major', note: 'wrong' } }
						}
					]
				}
			]
		);
		expect(summary[0]).toMatchObject({
			contestant: 'c1',
			ok: 1,
			structureOk: 1,
			chrF: 60,
			costPerTitleUsd: 0.1,
			secondsPerTitle: 10,
			judged: 1,
			accuracy: 5,
			majorPct: 0
		});
		expect(summary[1]).toMatchObject({ ok: 0, structureOk: 0, accuracy: 2, majorPct: 100 });
		expect(summary[1].byJudge.j1).toEqual({ judged: 1, accuracy: 2, fluency: 3, majorPct: 100 });
	});
});

describe('compare judge', () => {
	it('drops malformed judge entries instead of guessing', () => {
		const scores = parseJudgeAnswer({
			lines: [
				{
					lineId: 't1-1',
					scores: [
						{ label: 'A', accuracy: 5, fluency: 5, error: 'none', note: '' },
						{ label: 'B', accuracy: 9, fluency: 5, error: 'none', note: '' },
						{ label: 'C', accuracy: 3, fluency: 2, error: 'weird', note: 'hm' }
					]
				},
				{ lineId: 42, scores: [] },
				null
			]
		});
		expect([...scores.keys()]).toEqual(['t1-1']);
		const line = scores.get('t1-1')!;
		expect(line.get('A')).toEqual({ accuracy: 5, fluency: 5, error: 'none', note: '' });
		expect(line.has('B')).toBe(false);
		expect(line.get('C')?.error).toBe('none');
		expect(parseJudgeAnswer(null).size).toBe(0);
	});

	it('names the languages and lists candidates in letter order', () => {
		expect(judgeSystemPrompt('en', 'it')).toContain('Italian subtitle translations of English');
		const prompt = judgeBatchPrompt(
			[
				{
					id: 't1-3',
					role: 'dialogue',
					source: 'Hello',
					context: ['Before'],
					reference: null,
					candidates: [
						{ label: 'B', text: 'Salve' },
						{ label: 'A', text: null }
					]
				}
			],
			'en',
			'it'
		);
		expect(prompt).toContain('Human Italian: (no reference)');
		expect(prompt.indexOf('A: (no translation)')).toBeLessThan(prompt.indexOf('B: Salve'));
		expect(prompt).toMatch(/Score all 1 lines: t1-3\.$/);
	});

	it('suggests judges from services not in the race, at most two', () => {
		const backends = [
			{ id: 'a', kind: 'anthropic' as const, apiKey: '[REDACTED]', model: 'claude-haiku-5-5' },
			{ id: 'o', kind: 'openai' as const, apiKey: '[REDACTED]', model: 'gpt-6.1-terra' },
			{ id: 'g', kind: 'google' as const, apiKey: '[REDACTED]', model: 'gemini-4-neon' },
			{ id: 'x', kind: 'openai' as const, apiKey: null, model: 'gpt-6-luna' }
		];
		expect(suggestJudges(backends, ['anthropic', 'openai'])).toEqual([
			{ backendId: 'g', model: 'gemini-4-carbon', effort: 'low' },
			{ backendId: 'a', model: 'claude-opus-5-5', effort: 'low' }
		]);
		expect(suggestJudges([backends[3]], [])).toEqual([]);
	});

	it('caps spending at twice the estimate, within the monthly budget', () => {
		const base = {
			contestants: [],
			judges: [],
			unknownPrices: [],
			pricesChecked: [],
			overBudget: false,
			titlesWithoutReference: []
		};
		expect(spendingCap({ ...base, totalUsd: 1, monthSpendUsd: 0, monthlyBudgetUsd: null })).toBe(2);
		expect(
			spendingCap({ ...base, totalUsd: 0.05, monthSpendUsd: 0, monthlyBudgetUsd: null })
		).toBeCloseTo(0.3);
		expect(spendingCap({ ...base, totalUsd: 1, monthSpendUsd: 9, monthlyBudgetUsd: 10 })).toBe(1);
		expect(
			spendingCap({ ...base, totalUsd: null, monthSpendUsd: 0, monthlyBudgetUsd: null })
		).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Runner, with fake models

const store = new ComparisonStore(() => new Date('2026-12-19T12:00:00.000Z'));

function model(key: string, name: string, modelId: string): ComparisonModel {
	return {
		key,
		backendId: `b-${key}`,
		backendName: name,
		kind: 'anthropic',
		model: modelId,
		effort: null
	};
}

function settings(overrides: Partial<ComparisonSettings> = {}): ComparisonSettings {
	return {
		targetLanguage: 'it',
		titles: [
			{
				key: 't1',
				movieId: 'm1',
				episodeId: null,
				label: 'Test Movie (2024)',
				sourceSubtitleId: 'sub-en',
				sourceLanguage: 'en',
				sourceFormat: 'srt',
				referenceSubtitleId: 'sub-it'
			}
		],
		contestants: [
			model('c1', 'Fast', 'claude-haiku-5-5'),
			model('c2', 'Good', 'claude-sonnet-5-5')
		],
		judges: [model('j1', 'Judge', 'claude-opus-5-5')],
		dialogueLines: 4,
		signLines: 0,
		pricesChecked: ['2026-11-03'],
		capUsd: null,
		...overrides
	};
}

const usage = { ...emptyUsage(), inputTokens: 1000, outputTokens: 1000 };

function fakeResult(text: string, label: string): TranslateDocumentResult {
	const doc = parseSubtitleDocument(text, 'srt');
	return {
		ok: true,
		output: text,
		failedDialogue: [],
		unitTranslations: new Map(doc.units.map((u) => [u.id, `${label} ${u.id}`])),
		styles: [],
		learnedTerms: [],
		characters: [],
		summaries: [],
		episodeSummary: null,
		review: null,
		usage,
		costUsd: 0,
		servedBy: [],
		stats: {
			units: doc.units.length,
			unitsByRole: {},
			groups: 0,
			batches: 1,
			calls: 1,
			retries: 0,
			splits: 0,
			refusals: 0,
			fallbackCalls: 0,
			softAccepted: 0,
			keptOriginal: 0,
			overLength: 0
		} as TranslateDocumentResult['stats'],
		durationMs: 1234
	};
}

/** The judge gives A a 5 and everyone else a 3, for every line it is asked about. */
function judgeAnswer(request: BackendRequest): BackendResult {
	const ids = /Score all \d+ lines: (.*)\.$/.exec(request.prompt)![1].split(', ');
	const labels = [...request.prompt.matchAll(/^([A-F]): /gm)].map((m) => m[1]);
	const unique = [...new Set(labels)];
	return {
		data: {
			lines: ids.map((lineId) => ({
				lineId,
				scores: unique.map((label) => ({
					label,
					accuracy: label === 'A' ? 5 : 3,
					fluency: 4,
					error: label === 'A' ? 'none' : 'minor',
					note: ''
				}))
			}))
		},
		text: '',
		finishReason: 'stop',
		servedBy: 'judge',
		usage
	};
}

function deps(options: { onTranslate?: () => void } = {}) {
	const sources: Record<string, LoadedTranslationSource> = {
		'sub-en': {
			text: SRT,
			hash: 'h',
			candidate: { format: 'srt', language: 'en' } as LoadedTranslationSource['candidate']
		},
		'sub-it': {
			text: SRT_IT,
			hash: 'h2',
			candidate: { format: 'srt', language: 'it' } as LoadedTranslationSource['candidate']
		}
	};
	return {
		store,
		loadSource: async (id: string) => sources[id] ?? null,
		loadTitle: async () => ({ title: 'Test Movie', genres: [] }) as unknown as TitleContext,
		backendFor: (m: ComparisonModel) => {
			const backend: TranslationBackend = {
				config: { kind: 'anthropic', apiKey: 'k', model: m.model },
				async complete(request) {
					if (m.key.startsWith('j')) return judgeAnswer(request);
					return { data: {}, text: '', finishReason: 'stop', servedBy: m.model, usage };
				}
			};
			return { backend, price: null };
		},
		translate: async (input: TranslateDocumentInput) => {
			options.onTranslate?.();
			// One metered call per translation, like a one-batch document.
			await input.backend.complete({ system: '', context: '', prompt: '', schema: {} });
			return fakeResult(input.text, input.backend.config.model);
		}
	};
}

describe('compare runner', () => {
	beforeEach(() => {
		testDb.db.delete(subtitleTranslationComparisons).run();
		testDb.db.delete(subtitleTranslationBatches).run();
		testDb.db.delete(subtitleTranslationJobs).run();
	});

	it('translates with every model, judges blind and sums up', async () => {
		const row = store.create(settings(), 0.01);
		const claimed = store.claimNext()!;
		expect(claimed.id).toBe(row.id);

		expect(await runComparison(claimed, { deps: deps() })).toBe('completed');

		const done = store.get(row.id)!;
		expect(done.status).toBe('completed');
		expect(done.progress).toMatchObject({ phase: 'finished', runsDone: 2, runsTotal: 2 });
		const results = done.results!;
		expect(results.runs).toHaveLength(2);
		for (const run of results.runs) {
			expect(run).toMatchObject({ ok: true, error: null, structure: [] });
			expect(run.chrF).not.toBeNull();
			expect(store.getOutput(row.id, run.outputId!)?.output).toBe(SRT);
		}
		expect(results.lines).toHaveLength(4);
		for (const line of results.lines) {
			expect(line.reference).toBeTruthy();
			expect(line.candidates.map((c) => c.label).sort()).toEqual(['A', 'B']);
			for (const c of line.candidates) expect(c.scores.j1).toBeDefined();
		}
		expect(results.judgeErrors).toEqual([]);
		// Each line: "A" got 5, "B" got 3, whoever sat there; the summary follows the hidden letters.
		expect(results.summary.find((s) => s.contestant === 'c1')!.judged).toBe(4);
		expect(results.summary.reduce((sum, s) => sum + (s.accuracy ?? 0) * s.judged, 0)).toBe(
			4 * (5 + 3)
		);

		// Haiku + Sonnet + one Opus judge batch, each 1000 in / 1000 out.
		const expected = (0.1 + 0.5 + 2 + 10 + 4 + 20) / 1000;
		expect(done.costUsd).toBeCloseTo(expected, 6);
		const jobs = new SubtitleTranslationJobService(() => new Date('2026-12-19T12:00:00.000Z'));
		expect(jobs.monthSpendUsd()).toBeCloseTo(expected, 6);
	});

	it('stops at the spending cap and keeps what it has', async () => {
		store.create(settings({ capUsd: 0.0001 }), 0.00005);
		const claimed = store.claimNext()!;
		expect(await runComparison(claimed, { deps: deps() })).toBe('failed');
		const done = store.get(claimed.id)!;
		expect(done.status).toBe('failed');
		expect(done.error).toMatch(/spending cap of \$0\.00/);
		expect(done.results?.runs.length).toBeGreaterThan(0);
	});

	it('cancels a running test', async () => {
		store.create(settings(), 0.01);
		const claimed = store.claimNext()!;
		const outcome = await runComparison(claimed, {
			deps: deps({ onTranslate: () => store.requestCancel(claimed.id) })
		});
		expect(outcome).toBe('cancelled');
		expect(store.get(claimed.id)!.status).toBe('cancelled');
	});

	it('cancels a queued test at once and marks running ones failed after a restart', async () => {
		const queued = store.create(settings(), 0.01);
		expect(store.requestCancel(queued.id)).toBe('cancelled');
		expect(store.get(queued.id)!.status).toBe('cancelled');

		store.create(settings(), 0.01);
		const running = store.claimNext()!;
		const runner = new SubtitleComparisonRunner(store, async () => undefined, 10_000);
		runner.start();
		await runner.stop();
		expect(store.get(running.id)).toMatchObject({
			status: 'failed',
			error: 'Interrupted by a restart'
		});
	});
});

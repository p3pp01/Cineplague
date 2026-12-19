import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../../test/db-helper.js';
import { createEpisode, createMovie, createSeries } from '../../../../../test/fixtures/media.js';
import { episodes, movies, series, subtitleTranslationJobs } from '#lib/server/db/schema.js';
import { emptyUsage } from '../types.js';
import { parseAiTranslationMarker } from '../marker.js';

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

const { SubtitleTranslationJobService, BUDGET_ATTENTION_PREFIX } = await import('./jobs.js');
const { TranslationNotifier, summarizeJobs } = await import('./notifier.js');
const { addTranslationMarker } = await import('./run-job.js');

type Notifier = InstanceType<typeof TranslationNotifier>;
type Title = { movieId: string } | { seriesId: string };

const clock = new Date('2026-12-19T12:00:00.000Z');
const service = new SubtitleTranslationJobService(() => clock);

let published: Array<{ title: Title; summary: NonNullable<ReturnType<typeof summarizeJobs>> }>;
let budgets: Array<{ budgetUsd: number; spentUsd: number; languages: string[] }>;
let notifier: Notifier;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function addMovie(): string {
	const movie = createMovie({ tmdbId: Math.floor(Math.random() * 1e9) });
	testDb.db
		.insert(movies)
		.values(movie as typeof movies.$inferInsert)
		.run();
	return movie.id;
}

function addSeries(count: number): { seriesId: string; episodeIds: string[] } {
	const show = createSeries({ title: 'Show', tmdbId: Math.floor(Math.random() * 1e9) });
	testDb.db
		.insert(series)
		.values(show as typeof series.$inferInsert)
		.run();
	const episodeIds = Array.from({ length: count }, (_, i) => {
		const row = createEpisode({ seriesId: show.id, episodeNumber: i + 1, hasFile: true });
		testDb.db
			.insert(episodes)
			.values(row as typeof episodes.$inferInsert)
			.run();
		return row.id;
	});
	return { seriesId: show.id, episodeIds };
}

function enqueue(owner: { movieId: string } | { episodeId: string }, language = 'it'): string {
	return service.enqueue({
		...owner,
		requirementKey: `${language}|regular|any`,
		targetLanguage: language,
		isForced: false,
		isHearingImpaired: false,
		source: { kind: 'sidecar', subtitleId: 'sub-en', language: 'en', hash: 'h1' },
		trigger: 'manual'
	}).jobId;
}

function complete(id: string, costUsd: number | null = 0.01): void {
	service.markCompleted(id, {
		resultSubtitleId: `sub-${id}`,
		costUsd,
		usage: emptyUsage(),
		result: {}
	});
}

function notifiedAt(id: string): string | null {
	return (
		testDb.db
			.select({ at: subtitleTranslationJobs.notifiedAt })
			.from(subtitleTranslationJobs)
			.where(eq(subtitleTranslationJobs.id, id))
			.get()?.at ?? null
	);
}

beforeEach(async () => {
	testDb.db.delete(subtitleTranslationJobs).run();
	published = [];
	budgets = [];
	notifier = new TranslationNotifier({
		jobs: service,
		seriesOf: async (episodeId) =>
			testDb.db
				.select({ seriesId: episodes.seriesId })
				.from(episodes)
				.where(eq(episodes.id, episodeId))
				.get()?.seriesId ?? null,
		pendingTitles: async () => [],
		monthlyBudgetUsd: () => 5,
		publishSummary: (title, summary) => published.push({ title, summary }),
		publishBudget: (params) => budgets.push(params),
		now: () => clock,
		settleMs: 5,
		sweepDelayMs: 60 * 60_000
	});
	await notifier.init();
});

afterEach(() => notifier.stop());
afterAll(() => destroyTestDb(testDb));

describe('summarizeJobs', () => {
	it('counts, sums the cost and lists the episodes that need attention', () => {
		const base = { costUsd: null, lastError: null, episodeId: null, targetLanguage: 'it' };
		const jobs = [
			{ ...base, id: 'a', status: 'completed', costUsd: 0.02, episodeId: 'e1' },
			{
				...base,
				id: 'b',
				status: 'completed',
				costUsd: 0.03,
				episodeId: 'e2',
				targetLanguage: 'es'
			},
			{ ...base, id: 'c', status: 'needs_attention', lastError: 'Refused', episodeId: 'e3' },
			{ ...base, id: 'd', status: 'needs_attention', lastError: 'Refused', episodeId: 'e4' },
			{ ...base, id: 'e', status: 'superseded', episodeId: 'e5' },
			{ ...base, id: 'f', status: 'cancelled', episodeId: 'e6' }
		] as unknown as Parameters<typeof summarizeJobs>[0];

		const summary = summarizeJobs(jobs)!;
		expect(summary.translated).toBe(2);
		expect(summary.attention).toBe(2);
		expect(summary.skipped).toBe(1);
		expect(summary.costUsd).toBeCloseTo(0.05);
		expect(summary.languages).toEqual(['es', 'it']);
		expect(summary.errors).toEqual(['Refused']);
		expect(summary.episodeIds).toEqual(['e3', 'e4']);
	});

	it('has nothing to say when nothing was translated or stopped', () => {
		const jobs = [
			{ id: 'a', status: 'superseded', costUsd: null, targetLanguage: 'it' },
			{ id: 'b', status: 'cancelled', costUsd: null, targetLanguage: 'it' }
		] as unknown as Parameters<typeof summarizeJobs>[0];
		expect(summarizeJobs(jobs)).toBeNull();
	});
});

describe('TranslationNotifier', () => {
	it('sends one message per series once its last episode is done', async () => {
		const { seriesId, episodeIds } = addSeries(3);
		const ids = episodeIds.map((episodeId) => enqueue({ episodeId }));

		complete(ids[0]);
		await settle();
		// Two episodes still queued: nothing yet.
		expect(published).toEqual([]);

		complete(ids[1], 0.02);
		service.markNeedsAttention(ids[2], 'Dialogue could not be translated');
		await settle();

		expect(published).toHaveLength(1);
		expect(published[0].title).toEqual({ seriesId });
		expect(published[0].summary).toMatchObject({
			translated: 2,
			attention: 1,
			languages: ['it'],
			errors: ['Dialogue could not be translated'],
			episodeIds: [episodeIds[2]]
		});
		expect(published[0].summary.costUsd).toBeCloseTo(0.03);
		for (const id of ids) expect(notifiedAt(id)).not.toBeNull();

		// Already told: a second look sends nothing.
		expect(notifier.flush({ seriesId })).toBe(false);
	});

	it('announces a retried job again when it ends', async () => {
		const movieId = addMovie();
		const id = enqueue({ movieId });
		service.markNeedsAttention(id, 'No source subtitle');
		await settle();
		expect(published).toHaveLength(1);
		expect(published[0].summary.attention).toBe(1);

		expect(service.retry(id)).toBe('requeued');
		expect(notifiedAt(id)).toBeNull();
		complete(id);
		await settle();

		expect(published).toHaveLength(2);
		expect(published[1].title).toEqual({ movieId });
		expect(published[1].summary).toMatchObject({ translated: 1, attention: 0 });
	});

	it('stays quiet when the only outcome is a real subtitle arriving', async () => {
		const id = enqueue({ movieId: addMovie() });
		service.markSuperseded(id, 'A real subtitle arrived');
		await settle();
		expect(published).toEqual([]);
		expect(notifiedAt(id)).not.toBeNull();
	});

	it('warns about the monthly budget once', async () => {
		const first = enqueue({ movieId: addMovie() });
		const second = enqueue({ movieId: addMovie() });
		service.markNeedsAttention(first, `${BUDGET_ATTENTION_PREFIX} ($5.00) would be exceeded`);
		await settle();
		service.markNeedsAttention(second, `${BUDGET_ATTENTION_PREFIX} ($5.00) would be exceeded`);
		await settle();

		expect(budgets).toEqual([{ budgetUsd: 5, spentUsd: 0, languages: ['it'] }]);
	});

	it('sweeps titles left unannounced by a restart', async () => {
		const movieId = addMovie();
		const id = enqueue({ movieId });
		notifier.stop();
		complete(id);
		notifier = new TranslationNotifier({
			jobs: service,
			seriesOf: async () => null,
			pendingTitles: async () => [{ movieId }],
			monthlyBudgetUsd: () => null,
			publishSummary: (title, summary) => published.push({ title, summary }),
			publishBudget: (params) => budgets.push(params),
			now: () => clock,
			settleMs: 5,
			sweepDelayMs: 60 * 60_000
		});
		await notifier.init();
		expect(published).toEqual([]);

		await notifier.sweep();
		expect(published).toHaveLength(1);
		expect(published[0].summary.translated).toBe(1);
	});
});

describe('AI translation marker', () => {
	const ass = '[Script Info]\nTitle: Show\nScriptType: v4.00+\n\n[Events]\nDialogue: 0,a,b\n';

	it('reads back the marker a translation writes', () => {
		const marked = addTranslationMarker('\ufeff' + ass, 'ass', {
			sourceLanguage: 'en',
			jobId: 'job-1',
			model: 'gpt-6.1-terra'
		});
		expect(parseAiTranslationMarker(marked)).toEqual({
			sourceLanguage: 'en',
			jobId: 'job-1',
			model: 'gpt-6.1-terra'
		});
	});

	it('ignores files without it, and a marker quoted in the dialogue', () => {
		expect(parseAiTranslationMarker(ass)).toBeNull();
		expect(
			parseAiTranslationMarker(ass + '; Cinephage-AI-Translation: v1 source=en job=x model=y\n')
		).toBeNull();
	});
});

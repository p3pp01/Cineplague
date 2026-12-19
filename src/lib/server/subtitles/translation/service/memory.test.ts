import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../../test/db-helper.js';
import { createEpisode, createSeries } from '../../../../../test/fixtures/media.js';
import {
	episodes,
	series,
	subtitleTranslationBackends,
	subtitleTranslationJobs,
	translationMemory
} from '#lib/server/db/schema.js';
import { buildContextPrompt } from '../prompt.js';
import { buildSummaryPrompt, parseSummary } from '../summary.js';
import { emptyUsage, type TitleContext, type TranslationOptions } from '../types.js';
import type { TranslateDocumentResult } from '../pipeline.js';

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

const {
	containsTerm,
	loadGlossary,
	saveTerms,
	loadNotes,
	saveEpisodeSummary,
	loadPreviousSummaries,
	saveMemoryByUser,
	listMemory,
	setMemoryLocked,
	deleteMemoryEntry,
	MemoryEntryExistsError
} = await import('./memory.js');
const { SubtitleTranslationJobService } = await import('./jobs.js');
const { runTranslationJob } = await import('./run-job.js');

const scope = { scopeType: 'series' as const, scopeId: 'show-1', targetLanguage: 'it' };

beforeEach(() => {
	testDb.db.delete(translationMemory).run();
	testDb.db.delete(subtitleTranslationJobs).run();
	testDb.db.delete(episodes).run();
	testDb.db.delete(series).run();
});

testDb.db
	.insert(subtitleTranslationBackends)
	.values({ id: 'b1', name: 'OpenAI', kind: 'openai', model: 'm' })
	.run();

afterAll(() => destroyTestDb(testDb));

function addSeries() {
	const show = createSeries({ title: 'Azumanga', tmdbId: Math.floor(Math.random() * 1e9) });
	testDb.db
		.insert(series)
		.values(show as typeof series.$inferInsert)
		.run();
	const episode = (seasonNumber: number, episodeNumber: number, overview: string | null = null) => {
		const row = createEpisode({
			seriesId: show.id,
			seasonNumber,
			episodeNumber,
			title: `Ep ${episodeNumber}`,
			overview
		});
		testDb.db
			.insert(episodes)
			.values(row as typeof episodes.$inferInsert)
			.run();
		return row.id;
	};
	return { seriesId: show.id, episode };
}

describe('glossary', () => {
	it('finds whole words and phrases only, ignoring case', () => {
		expect(containsTerm('Hello, Chiyo-chan!', 'chiyo-chan')).toBe(true);
		expect(containsTerm('Kenji arrived', 'Ken')).toBe(false);
		expect(containsTerm('the Ken.', 'Ken')).toBe(true);
		expect(containsTerm('Meow Meow Paradise opens', 'Meow Meow Paradise')).toBe(true);
		expect(containsTerm('anything', '  ')).toBe(false);
		expect(containsTerm('a (b) c', '(b)')).toBe(true);
	});

	it('sends only the terms of this episode, locked ones first, then the most seen', () => {
		saveTerms(scope, [
			{ source: 'Osaka', target: 'Osaka', kind: 'name', note: 'girl' },
			{ source: 'Tomo', target: 'Tomo', kind: 'name', note: '' },
			{ source: 'Yukari', target: 'Yukari', kind: 'name', note: '' }
		]);
		saveTerms(scope, [], [{ source: 'tomo', target: 'Tomo', kind: 'name', note: '' }]);
		const yukari = listMemory(scope).find((e) => e.source === 'Yukari')!;
		setMemoryLocked('series', 'show-1', yukari.id, true);

		const glossary = loadGlossary(scope, 'Yukari-sensei looks at Tomo. Tomo laughs.');
		expect(glossary.map((g) => g.source)).toEqual(['Yukari', 'Tomo']);
		expect(loadGlossary({ ...scope, targetLanguage: 'de' }, 'Tomo')).toEqual([]);
	});

	it('keeps a known rendering and records a different one as a conflict', () => {
		saveTerms(scope, [{ source: 'Chiyo-chan', target: 'Chiyo-chan', kind: 'name', note: '' }]);
		saveTerms(scope, [{ source: 'chiyo-chan', target: 'piccola Chiyo', kind: 'name', note: 'x' }]);
		const [entry] = listMemory(scope);
		expect(entry.target).toBe('Chiyo-chan');
		expect(entry.occurrences).toBe(2);
		expect(entry.data.conflicts).toEqual([expect.objectContaining({ target: 'piccola Chiyo' })]);
	});

	it('counts a term once per job even when learned and used', () => {
		saveTerms(scope, [{ source: 'Osaka', target: 'Osaka', kind: 'name', note: '' }]);
		saveTerms(
			scope,
			[{ source: 'Osaka', target: 'Osaka', kind: 'name', note: '' }],
			[{ source: 'Osaka', target: 'Osaka', kind: 'name', note: '' }]
		);
		expect(listMemory(scope)[0].occurrences).toBe(2);
	});
});

describe('user edits', () => {
	it('locks what the user writes and refuses a duplicate key', () => {
		const added = saveMemoryByUser(scope, {
			kind: 'term',
			source: 'Nyamo',
			target: 'Nyamo',
			termKind: 'name',
			note: ''
		});
		expect(added).toMatchObject({ origin: 'user', locked: true });
		expect(() =>
			saveMemoryByUser(scope, {
				kind: 'term',
				source: 'Nyamo',
				target: 'Nyamo-sensei',
				termKind: 'name',
				note: ''
			})
		).toThrow(MemoryEntryExistsError);
		// The model cannot change a locked term.
		saveTerms(scope, [{ source: 'Nyamo', target: 'Nyamo-sensei', kind: 'name', note: '' }]);
		expect(listMemory(scope)[0].target).toBe('Nyamo');
	});

	it('keeps a note in place when it is edited, and deletes only within the scope', () => {
		const note = saveMemoryByUser(scope, { kind: 'note', text: 'colloquial register' });
		const edited = saveMemoryByUser(scope, { kind: 'note', text: 'very colloquial' }, note.id);
		expect(edited.id).toBe(note.id);
		expect(edited.source).toBe(note.source);
		expect(loadNotes(scope)).toEqual(['very colloquial']);
		expect(deleteMemoryEntry('series', 'other-show', note.id)).toBe(false);
		expect(deleteMemoryEntry('series', 'show-1', note.id)).toBe(true);
		expect(loadNotes(scope)).toEqual([]);
	});
});

describe('episode summaries', () => {
	it('gives the two previous episodes, oldest first, with the TMDB plot as fallback', () => {
		const { seriesId, episode } = addSeries();
		const s = { ...scope, scopeId: seriesId };
		const e1 = episode(1, 1, 'Plot one');
		const e2 = episode(1, 2, 'Plot two');
		const e3 = episode(1, 3);
		const special = episode(0, 1, 'Special plot');
		saveEpisodeSummary(s, e2, 'Osaka meets Chiyo.', { season: 1, episode: 2, jobId: 'j' });

		expect(loadPreviousSummaries(s, e3)).toEqual([
			{ label: 'S01E01 · Ep 1', summary: 'Plot one', from: 'overview' },
			{ label: 'S01E02 · Ep 2', summary: 'Osaka meets Chiyo.', from: 'memory' }
		]);
		expect(loadPreviousSummaries(s, e1)).toEqual([]);
		// Specials do not come before the regular seasons.
		expect(loadPreviousSummaries(s, e1).some((p) => p.summary === 'Special plot')).toBe(false);
		expect(loadPreviousSummaries(s, special)).toEqual([]);
	});

	it('never overwrites a summary the user locked', () => {
		const { seriesId, episode } = addSeries();
		const s = { ...scope, scopeId: seriesId };
		const e1 = episode(1, 1);
		saveMemoryByUser(s, { kind: 'summary', episodeId: e1, text: 'Mine.' });
		saveEpisodeSummary(s, e1, 'The model.', { season: 1, episode: 1, jobId: 'j' });
		expect(listMemory(s).find((e) => e.kind === 'summary')?.target).toBe('Mine.');
	});
});

describe('watching order in the queue', () => {
	const clock = new Date('2026-12-19T20:00:00.000Z');
	const service = new SubtitleTranslationJobService(() => clock);
	const enqueue = (episodeId: string, language = 'it') =>
		service.enqueue({
			episodeId,
			requirementKey: `${language}|regular|any`,
			targetLanguage: language,
			isForced: false,
			isHearingImpaired: false,
			source: { kind: 'embedded', streamIndex: 2, language: 'en', hash: `h-${episodeId}` },
			trigger: 'manual',
			priorityBoost: 0
		}).jobId;

	it('waits for an earlier episode that is queued or running', () => {
		const { episode } = addSeries();
		const e1 = episode(1, 1);
		const e2 = episode(1, 2);
		// Queued in the wrong order, with the later episode first in priority.
		const j2 = service.enqueue({
			episodeId: e2,
			requirementKey: 'it|regular|any',
			targetLanguage: 'it',
			isForced: false,
			isHearingImpaired: false,
			source: { kind: 'embedded', streamIndex: 2, language: 'en', hash: 'h2' },
			trigger: 'manual',
			priorityBoost: 5
		}).jobId;
		const j1 = enqueue(e1);
		expect(service.claimNext()?.id).toBe(j1);
		// Episode 1 is running: episode 2 still waits.
		expect(service.claimNext()).toBeNull();
		service.markCompleted(j1, {
			resultSubtitleId: 'x',
			costUsd: 0,
			usage: emptyUsage(),
			result: {}
		});
		expect(service.claimNext()?.id).toBe(j2);
	});

	it('does not wait for another language, a stuck episode or a special', () => {
		const { episode } = addSeries();
		const special = episode(0, 1);
		const e1 = episode(1, 1);
		const e2 = episode(1, 2);
		enqueue(e1, 'de');
		const stuck = enqueue(special);
		service.markNeedsAttention(stuck, 'check me');
		const j2 = enqueue(e2);
		enqueue(special, 'fr');
		const claimed = [service.claimNext()?.id, service.claimNext()?.id, service.claimNext()?.id];
		expect(claimed).toContain(j2);
	});
});

describe('prompts', () => {
	const title: TitleContext = { title: 'Azumanga Daioh', season: 1, episode: 3 } as TitleContext;
	const options = {
		sourceLanguage: 'en',
		targetLanguage: 'it',
		honorifics: 'as-source'
	} as TranslationOptions;

	it('puts the previous episodes and the style notes in the job context', () => {
		const context = buildContextPrompt(title, options, [], [], {
			notes: ['Keep it colloquial'],
			previousEpisodes: [{ label: 'S01E02', summary: 'Osaka meets Chiyo.' }]
		});
		expect(context).toContain('Previous episodes');
		expect(context).toContain('- S01E02: Osaka meets Chiyo.');
		expect(context).toContain('- Keep it colloquial');
		expect(buildContextPrompt(title, options, [])).not.toContain('Previous episodes');
	});

	it('asks for the episode summary from the scene notes and cleans the answer', () => {
		const prompt = buildSummaryPrompt(title, ['Scene one.', 'Scene two.']);
		expect(prompt).toContain('S01E03');
		expect(prompt).toContain('1. Scene one.\n2. Scene two.');
		expect(parseSummary({ summary: '  A\n  B ' })).toBe('A B');
		expect(parseSummary(null)).toBe('');
	});
});

describe('a job with series memory', () => {
	it('sends the glossary, notes and previous episodes, then saves terms and the summary', async () => {
		const { seriesId, episode } = addSeries();
		const e1 = episode(1, 1, 'Plot one');
		const e2 = episode(1, 2);
		const s = { ...scope, scopeId: seriesId };
		saveTerms(s, [
			{ source: 'Torako', target: 'Torako', kind: 'name', note: '' },
			{ source: 'Absent', target: 'Assente', kind: 'term', note: '' }
		]);
		saveMemoryByUser(s, { kind: 'note', text: 'Colloquial' });

		const service = new SubtitleTranslationJobService();
		service.enqueue({
			episodeId: e2,
			requirementKey: 'it|regular|any',
			targetLanguage: 'it',
			isForced: false,
			isHearingImpaired: false,
			source: { kind: 'embedded', streamIndex: 2, language: 'en', hash: 'h' },
			trigger: 'manual'
		});
		const job = service.claimNext()!;
		const ass =
			'[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello Torako\n';
		const translate = vi.fn(
			async () =>
				({
					ok: true,
					output: ass.replace('Hello', 'Ciao'),
					failedDialogue: [],
					unitTranslations: new Map(),
					styles: [],
					learnedTerms: [{ source: 'Ojou', target: 'Signorina', kind: 'term', note: '' }],
					characters: [],
					summaries: ['Scene.'],
					episodeSummary: 'Torako visits.',
					usage: emptyUsage(),
					costUsd: 0,
					servedBy: ['m'],
					stats: {},
					durationMs: 1
				}) as unknown as TranslateDocumentResult
		);
		const missing = {
			satisfied: false,
			missing: [{ tag: 'it', variant: 'regular' as const, accessibility: 'any' as const }],
			existing: []
		};
		const outcome = await runTranslationJob(job, {
			deps: {
				jobs: service,
				backends: () =>
					[{ id: 'b1', name: 'B', kind: 'openai', model: 'm', settings: null }] as never,
				createBackend: () => ({ config: { kind: 'openai', apiKey: '', model: 'm' } }) as never,
				loadSource: async () =>
					({
						candidate: {
							kind: 'embedded',
							subtitleId: 'embedded:2',
							streamIndex: 2,
							language: 'en',
							format: 'ass',
							isHearingImpaired: false,
							wasSynced: true,
							syncOffset: null,
							movieFileId: null
						},
						text: ass,
						hash: 'h'
					}) as never,
				loadTitle: async () =>
					({
						title: { title: 'Azumanga', season: 1, episode: 2 },
						scope: { scopeType: 'series', scopeId: seriesId }
					}) as never,
				subtitleStatus: async () => missing,
				save: async () => ({ subtitleId: 'new' }) as never,
				translate: translate as never
			}
		});
		expect({ outcome, error: service.getJob(job.id)?.lastError ?? null }).toEqual({
			outcome: 'completed',
			error: null
		});
		const input = (translate.mock.calls as unknown as unknown[][])[0][0] as Record<string, unknown>;
		expect((input.glossary as Array<{ source: string }>).map((g) => g.source)).toEqual(['Torako']);
		expect(input.memory).toEqual({
			notes: ['Colloquial'],
			previousEpisodes: [{ label: 'S01E01 · Ep 1', summary: 'Plot one', from: 'overview' }]
		});
		expect(input.summarizeEpisode).toBe(true);

		const saved = listMemory(s);
		expect(saved.find((e) => e.kind === 'summary')).toMatchObject({
			source: e2,
			target: 'Torako visits.'
		});
		expect(saved.find((e) => e.source === 'Ojou')?.target).toBe('Signorina');
		expect(saved.find((e) => e.source === 'Torako')?.occurrences).toBe(2);
		expect(saved.find((e) => e.source === 'Absent')?.occurrences).toBe(1);
		void e1;
	});
});

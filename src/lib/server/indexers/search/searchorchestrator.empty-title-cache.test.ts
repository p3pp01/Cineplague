import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_TITLE_CACHE_TTL_MS, SearchOrchestrator } from './SearchOrchestrator';
import {
	type IIndexer,
	type IndexerCapabilities,
	type IndexerProtocol,
	type ReleaseResult,
	type SearchCriteria,
	type TvSearchCriteria
} from '../types';
import { createMockIndexer } from '../../../../test/fixtures/indexers.js';

vi.mock('../features.js', async () => {
	const actual = await vi.importActual<typeof import('../features.js')>('../features.js');
	return { ...actual, getIndexerFeatures: async () => actual.NO_INDEXER_FEATURES };
});

const capabilities: IndexerCapabilities = {
	search: { available: true, supportedParams: ['q'] },
	tvSearch: { available: true, supportedParams: ['q', 'season', 'ep'] },
	movieSearch: { available: true, supportedParams: ['q', 'year'] },
	categories: new Map(),
	supportsPagination: true,
	supportsInfoHash: false,
	limitMax: 100,
	limitDefault: 50,
	searchFormats: { episode: ['standard', 'european', 'compact'] }
};

function buildIndexer(
	search: (criteria: SearchCriteria) => Promise<ReleaseResult[]>,
	id = 'il-corsaro-blu'
): IIndexer {
	return createMockIndexer({
		id,
		name: id,
		capabilities: capabilities as unknown as Record<string, unknown>,
		baseUrl: 'https://example.test',
		search: search as unknown as (...args: unknown[]) => unknown
	}) as unknown as IIndexer;
}

function release(title: string): ReleaseResult {
	return {
		guid: title,
		title,
		downloadUrl: 'https://example.test/download',
		publishDate: new Date(),
		size: 0,
		indexerId: 'il-corsaro-blu',
		indexerName: 'il-corsaro-blu',
		protocol: 'torrent' as IndexerProtocol,
		categories: []
	};
}

/** An upgrade sweep's episode search for an anime with alternate titles. */
function episodeSearch(
	episode: number,
	overrides: Partial<TvSearchCriteria> = {}
): TvSearchCriteria {
	return {
		searchType: 'tv',
		searchSource: 'automatic',
		query: 'Nichijou - My Ordinary Life',
		searchTitles: ['Nichijou - My Ordinary Life', 'Nichijō', '日常'],
		season: 1,
		episode,
		absoluteEpisode: episode,
		isAnime: true,
		...overrides
	};
}

type PrivateApi = {
	executeMultiTitleTextSearch(
		indexer: IIndexer,
		criteria: SearchCriteria
	): Promise<ReleaseResult[]>;
};

function search(orchestrator: SearchOrchestrator, indexer: IIndexer, criteria: SearchCriteria) {
	return (orchestrator as unknown as PrivateApi).executeMultiTitleTextSearch(indexer, criteria);
}

describe('SearchOrchestrator empty-title cache (automatic TV searches)', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('skips a tracker on later episodes once every title found nothing there', async () => {
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		const indexer = buildIndexer(async (criteria) => {
			queries.push(criteria);
			return [];
		});

		await search(orchestrator, indexer, episodeSearch(1));
		const firstEpisodeQueries = queries.length;
		expect(firstEpisodeQueries).toBeGreaterThan(3);

		await search(orchestrator, indexer, episodeSearch(2));
		await search(orchestrator, indexer, episodeSearch(3, { season: 2 }));

		expect(queries).toHaveLength(firstEpisodeQueries);
	});

	it('keeps querying titles that returned rows and skips only the empty ones', async () => {
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		// The tracker files the show under its romaji title only; other titles
		// match nothing, and the romaji rows are other episodes.
		const indexer = buildIndexer(async (criteria) => {
			queries.push(criteria);
			return criteria.query === 'Nichijō'
				? [release(`Nichijō S02E20 1080p WEB-DL ${queries.length}`)]
				: [];
		});

		await search(orchestrator, indexer, episodeSearch(1));
		queries.length = 0;
		await search(orchestrator, indexer, episodeSearch(2));

		expect(queries.length).toBeGreaterThan(0);
		expect(new Set(queries.map((c) => c.query))).toEqual(new Set(['Nichijō']));
	});

	it('does not remember a title when a variant failed', async () => {
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		const indexer = buildIndexer(async (criteria) => {
			queries.push(criteria);
			if (criteria.query === '日常' && isTitleOnly(criteria)) throw new Error('timeout');
			return [];
		});

		await search(orchestrator, indexer, episodeSearch(1));
		queries.length = 0;
		await search(orchestrator, indexer, episodeSearch(2));

		expect(new Set(queries.map((c) => c.query))).toEqual(new Set(['日常']));
	});

	it('never skips titles for interactive searches', async () => {
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		const indexer = buildIndexer(async (criteria) => {
			queries.push(criteria);
			return [];
		});

		await search(orchestrator, indexer, episodeSearch(1));
		const automaticQueries = queries.length;
		queries.length = 0;
		await search(orchestrator, indexer, episodeSearch(2, { searchSource: 'interactive' }));

		expect(queries).toHaveLength(automaticQueries);
	});

	it('keeps the cache per indexer', async () => {
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		const empty = async (criteria: SearchCriteria) => {
			queries.push(criteria);
			return [];
		};

		await search(orchestrator, buildIndexer(empty, 'il-corsaro-blu'), episodeSearch(1));
		const perIndexer = queries.length;
		queries.length = 0;
		await search(orchestrator, buildIndexer(empty, 'other-tracker'), episodeSearch(2));

		expect(queries).toHaveLength(perIndexer);
	});

	it('asks the tracker again once the entry expires', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-19T20:00:00Z'));
		const orchestrator = new SearchOrchestrator();
		const queries: SearchCriteria[] = [];
		const indexer = buildIndexer(async (criteria) => {
			queries.push(criteria);
			return [];
		});

		await search(orchestrator, indexer, episodeSearch(1));
		const firstEpisodeQueries = queries.length;
		queries.length = 0;

		vi.setSystemTime(new Date(Date.now() + EMPTY_TITLE_CACHE_TTL_MS + 1));
		await search(orchestrator, indexer, episodeSearch(2));

		expect(queries).toHaveLength(firstEpisodeQueries);
	});
});

function isTitleOnly(criteria: SearchCriteria): boolean {
	const tv = criteria as TvSearchCriteria;
	return (
		tv.season === undefined && tv.episode === undefined && tv.preferredEpisodeFormat === undefined
	);
}

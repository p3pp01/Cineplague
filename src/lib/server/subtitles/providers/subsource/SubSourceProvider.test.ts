import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	isForcedSubtitle,
	isHearingImpairedSubtitle,
	matchEpisodeRelease,
	retryAfterSeconds,
	SubSourceProvider
} from './SubSourceProvider';
import type { SubSourceSubtitle } from './types';
import type { SubtitleSearchCriteria } from '../../types';
import {
	AuthenticationError,
	ConfigurationError,
	TooManyRequests
} from '../../errors/ProviderErrors';

// Provider requests go through safeFetch -> the pinned fetchWithTimeout;
// here it defers to the stubbed global fetch (no DNS in unit tests).
vi.mock('#lib/server/http/ssrf-protection.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/http/ssrf-protection.js')>()),
	fetchWithTimeout: (url: string, init: RequestInit, timeoutMs = 30000) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
	}
}));

/**
 * Answers recorded from api.subsource.net on 2026-12-18, trimmed to the fields
 * the provider reads.
 */
const INCEPTION_TITLE = {
	movieId: 46839,
	title: 'Inception',
	alternateTitle: '',
	type: 'movie',
	releaseYear: 2010,
	imdbId: 'tt1375666',
	season: null,
	subtitleCount: 456
};

const INCEPTION_ITALIAN: SubSourceSubtitle = {
	subtitleId: 386616,
	movieId: 46839,
	language: 'italian',
	releaseInfo: ['Inception 720p1080p sub by IScrew www.ITALIANSHARE.net'],
	commentary: '[www.ITALIANSHARE.net - Sezione ISubs Movies, venite a trovarci]',
	hearingImpaired: false,
	foreignParts: false,
	downloads: 12,
	rating: { good: 0, bad: 0, total: 0 },
	uploaderId: 263654,
	contributors: [{ id: 263654, displayname: 'enigmista' }],
	link: '/subtitle/inception-2010/italian/386616',
	createdAt: '2010-11-20T09:22:00.000Z'
};

const BREAKING_BAD_S2 = {
	movieId: 23145,
	title: 'Breaking Bad',
	type: 'tvseries',
	releaseYear: 2009,
	imdbId: 'tt0903747',
	season: 2,
	subtitleCount: 429
};

/** Release names of the Breaking Bad season 2 title: it also lists other episodes and S03. */
function bbItem(
	subtitleId: number,
	releaseInfo: string[],
	language = 'italian'
): SubSourceSubtitle {
	return {
		subtitleId,
		movieId: 23145,
		language,
		releaseInfo,
		hearingImpaired: false,
		foreignParts: false,
		downloads: 10,
		contributors: [],
		link: `/subtitle/breaking-bad-second-season/${language}/${subtitleId}`
	};
}

const BREAKING_BAD_S2_SUBTITLES = [
	bbItem(802921, ['breaking.bad.s02e13.720p.hdtv.x264-2hd']),
	bbItem(796535, ['breaking.bad.s02e07.720p.hdtv.x264-ctu']),
	bbItem(891977, ['Breaking.Bad.S02.Season.2.720p.BRrip.x264-VisionX']),
	bbItem(2782533, ['Breaking.Bad.S03.1080p.Bluray.x265-YAWNiX']),
	bbItem(1, ['Breaking Bad subs by somebody']),
	bbItem(2, ['breaking.bad.s02e07.720p.hdtv.x264-ctu'], 'klingon')
];

const ok = (data: unknown, pagination = { page: 1, limit: 100, total: 1, pages: 1 }) =>
	new Response(JSON.stringify({ success: true, data, pagination }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});

function provider(apiKey = 'test-key'): SubSourceProvider {
	return new SubSourceProvider({
		id: 'ss',
		name: 'SubSource',
		implementation: 'subsource',
		enabled: true,
		priority: 26,
		apiKey,
		requestsPerMinute: 50,
		consecutiveFailures: 0
	});
}

/** Route mocked API calls by path; records the URLs. */
function mockApi(routes: Record<string, (url: URL) => Response>) {
	const calls: URL[] = [];
	const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		calls.push(url);
		expect(new Headers(init?.headers).get('X-API-Key')).toBe('test-key');
		const route = Object.keys(routes).find((path) => url.pathname.endsWith(path));
		return route ? routes[route](url) : new Response('{}', { status: 404 });
	});
	vi.stubGlobal('fetch', fetchMock);
	return calls;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('matchEpisodeRelease', () => {
	it('keeps the release naming the episode', () => {
		expect(matchEpisodeRelease(['breaking.bad.s02e07.720p.hdtv.x264-ctu'], 2, 7)).toEqual({
			kind: 'episode',
			releaseName: 'breaking.bad.s02e07.720p.hdtv.x264-ctu'
		});
	});

	it('finds the episode among the names of a multi-name subtitle', () => {
		const names = [
			'Yofukashi no Uta Season 2 - 12 (BD 1080p AVC Opus) [kikuri]',
			"S02E01 - That time's not for us.eng",
			"S02E02 - I've been looking for you.eng"
		];
		expect(matchEpisodeRelease(names, 2, 2)?.releaseName).toBe(names[2]);
	});

	it('reads an anime-style number within the season title', () => {
		const name = 'Rascal Does Not Dream a Bunny Girl Senpai - 13 [Crunchyroll]';
		expect(matchEpisodeRelease([name], 1, 13)?.kind).toBe('episode');
		expect(matchEpisodeRelease([name], 1, 12)).toBeNull();
	});

	it('keeps a pack of the wanted season, not of another', () => {
		expect(
			matchEpisodeRelease(['Breaking.Bad.S02.Season.2.720p.BRrip.x264-VisionX'], 2, 7)?.kind
		).toBe('pack');
		expect(matchEpisodeRelease(['Breaking Bad - Season 2 (WEBRip)'], 2, 7)?.kind).toBe('pack');
		expect(matchEpisodeRelease(['Breaking.Bad.S03.1080p.Bluray.x265-YAWNiX'], 2, 7)).toBeNull();
	});

	it('drops another episode and names that say nothing about episodes', () => {
		expect(matchEpisodeRelease(['breaking.bad.s02e13.720p.hdtv.x264-2hd'], 2, 7)).toBeNull();
		expect(matchEpisodeRelease(['Breaking Bad subs by somebody'], 2, 7)).toBeNull();
		expect(matchEpisodeRelease([], 2, 7)).toBeNull();
	});
});

describe('hearing-impaired and forced flags', () => {
	it('reads the flags and the uploader comment', () => {
		expect(isHearingImpairedSubtitle({ ...INCEPTION_ITALIAN, hearingImpaired: true })).toBe(true);
		expect(isHearingImpairedSubtitle({ ...INCEPTION_ITALIAN, commentary: 'SDH version' })).toBe(
			true
		);
		expect(
			isHearingImpairedSubtitle({ ...INCEPTION_ITALIAN, commentary: 'non-SDH, HI removed' })
		).toBe(false);
		expect(isHearingImpairedSubtitle(INCEPTION_ITALIAN)).toBe(false);

		expect(isForcedSubtitle({ ...INCEPTION_ITALIAN, foreignParts: true })).toBe(true);
		expect(isForcedSubtitle({ ...INCEPTION_ITALIAN, commentary: 'Forced only' })).toBe(true);
		expect(isForcedSubtitle(INCEPTION_ITALIAN)).toBe(false);
	});
});

describe('SubSourceProvider.search', () => {
	const movie: SubtitleSearchCriteria = {
		title: 'Inception',
		year: 2010,
		imdbId: 'tt1375666',
		languages: ['it']
	};

	it('finds a movie by IMDb id and maps its subtitles', async () => {
		const calls = mockApi({
			'/movies/search': () => ok([INCEPTION_TITLE]),
			'/subtitles': () => ok([INCEPTION_ITALIAN])
		});

		const results = await provider().search(movie);

		expect(calls[0].searchParams.get('searchType')).toBe('imdb');
		expect(calls[0].searchParams.get('imdb')).toBe('tt1375666');
		expect(calls[1].searchParams.get('movieId')).toBe('46839');
		expect(calls[1].searchParams.get('language')).toBe('italian');
		expect(results).toEqual([
			expect.objectContaining({
				providerSubtitleId: '386616',
				language: 'it',
				releaseName: 'Inception 720p1080p sub by IScrew www.ITALIANSHARE.net',
				isForced: false,
				isHearingImpaired: false,
				downloadCount: 12,
				uploader: 'enigmista',
				pageLink: 'https://subsource.net/subtitle/inception-2010/italian/386616'
			})
		]);
	});

	it('keeps only the wanted episode and its season packs', async () => {
		const calls = mockApi({
			'/movies/search': () => ok([BREAKING_BAD_S2]),
			'/subtitles': () => ok(BREAKING_BAD_S2_SUBTITLES)
		});

		const results = await provider().search({
			title: 'Negro Y Azul',
			seriesTitle: 'Breaking Bad',
			imdbId: 'tt0903747',
			season: 2,
			episode: 7,
			languages: ['it']
		});

		expect(calls[0].searchParams.get('season')).toBe('2');
		expect(results.map((r) => r.providerSubtitleId)).toEqual(['796535', '891977']);
	});

	it('falls back to a name search, matching the name and the season', async () => {
		const calls = mockApi({
			'/movies/search': (url) =>
				url.searchParams.get('searchType') === 'imdb'
					? ok([])
					: ok([
							{ ...BREAKING_BAD_S2, movieId: 9, title: 'Breaking Bad Wolf', season: 2 },
							{ ...BREAKING_BAD_S2, movieId: 8, season: 1 },
							BREAKING_BAD_S2
						]),
			'/subtitles': () => ok(BREAKING_BAD_S2_SUBTITLES.slice(1, 2))
		});

		const results = await provider().search({
			title: 'Negro Y Azul',
			seriesTitle: 'Breaking Bad',
			imdbId: 'tt9999999',
			season: 2,
			episode: 7,
			languages: ['it']
		});

		expect(calls[1].searchParams.get('searchType')).toBe('text');
		expect(calls[1].searchParams.get('q')).toBe('breaking bad');
		expect(calls[2].searchParams.get('movieId')).toBe('23145');
		expect(results).toHaveLength(1);
	});

	it('reads further pages up to the last one', async () => {
		const calls = mockApi({
			'/movies/search': () => ok([{ ...INCEPTION_TITLE, movieId: 1 }]),
			'/subtitles': (url) => {
				const page = Number(url.searchParams.get('page'));
				return ok([{ ...INCEPTION_ITALIAN, subtitleId: page }], {
					page,
					limit: 100,
					total: 2,
					pages: 2
				});
			}
		});

		const results = await provider().search({ ...movie, imdbId: 'tt0000001' });

		expect(calls.filter((url) => url.pathname.endsWith('/subtitles'))).toHaveLength(2);
		expect(results.map((r) => r.providerSubtitleId)).toEqual(['1', '2']);
	});

	it('asks for nothing when no requested language exists on SubSource', async () => {
		const calls = mockApi({});
		expect(await provider().search({ ...movie, languages: ['tlh'] })).toEqual([]);
		expect(calls).toHaveLength(0);
	});

	it('requires an API key', async () => {
		await expect(provider('').search(movie)).rejects.toBeInstanceOf(ConfigurationError);
	});

	it('reports a rejected key and a rate limit as typed errors', async () => {
		mockApi({ '/movies/search': () => new Response('{}', { status: 401 }) });
		await expect(provider().search({ ...movie, imdbId: 'tt0000002' })).rejects.toBeInstanceOf(
			AuthenticationError
		);

		mockApi({
			'/movies/search': () =>
				new Response(JSON.stringify({ error: 'Rate limit exceeded', retryAfter: 3600 }), {
					status: 429,
					headers: { 'x-ratelimit-reset': new Date(Date.now() + 30_000).toISOString() }
				})
		});
		const error = await provider()
			.search({ ...movie, imdbId: 'tt0000003' })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(TooManyRequests);
		// The daily quota (body) outlasts the minute window (header).
		expect((error as TooManyRequests).retryAfter).toBe(3600);
	});
});

describe('retryAfterSeconds', () => {
	it('uses the minute window reset when that is all there is', async () => {
		const response = new Response('', {
			status: 429,
			headers: { 'x-ratelimit-reset': new Date(Date.now() + 20_000).toISOString() }
		});
		const wait = await retryAfterSeconds(response);
		expect(wait).toBeGreaterThanOrEqual(19);
		expect(wait).toBeLessThanOrEqual(21);
	});

	it('returns undefined without any hint', async () => {
		expect(await retryAfterSeconds(new Response('', { status: 429 }))).toBeUndefined();
	});
});

describe('SubSourceProvider.download', () => {
	it('returns the archive bytes as served', async () => {
		const zip = Buffer.from('PK\x03\x04 fake zip');
		mockApi({ '/subtitles/386616/download': () => new Response(zip, { status: 200 }) });

		const content = await provider().download({
			providerId: 'ss',
			providerName: 'SubSource',
			providerSubtitleId: '386616',
			language: 'it',
			title: 'Inception',
			isForced: false,
			isHearingImpaired: false,
			format: 'srt',
			isHashMatch: false,
			matchScore: 0
		});

		expect(content.equals(zip)).toBe(true);
	});
});

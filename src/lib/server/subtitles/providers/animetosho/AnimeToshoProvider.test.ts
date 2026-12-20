import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	AnimeToshoProvider,
	classifyRelease,
	clearAnimeToshoCache,
	pickFiles,
	REQUEST_TIMEOUT_MS,
	releaseMatchesIds,
	titleWordsIn,
	trackFormat,
	trackLanguage
} from './AnimeToshoProvider';
import type { AnimeToshoAttachment, AnimeToshoEntry, AnimeToshoTorrent } from './types';
import type { SubtitleSearchCriteria } from '../../types';
import { TooManyRequests } from '../../errors/ProviderErrors';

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
 * A release as served by feed.animetosho.net on 2026-12-18, trimmed to three
 * of its fifteen subtitle tracks and the fields the provider reads.
 */
const FRIEREN_TITLE =
	'[Erai-raws] Sousou no Frieren 2nd Season - 05 [1080p CR WEB-DL AVC AAC][MultiSub][42940134]';
const FRIEREN_SIZE = 1475991647;
const FRIEREN_HASH = 'a40a43dd84f1c37c91ffaf92921060f0d7620eac';
const STORAGE = 'https://storage.animetosho.net/attachments/002a3';

function track(id: number, file: string, info: AnimeToshoAttachment['info']): AnimeToshoAttachment {
	return { id, type: 'subtitle', info, url: `${STORAGE}/${file}.xz?filename=track.ass` };
}

const FRIEREN_05: AnimeToshoTorrent = {
	id: 593368,
	title: FRIEREN_TITLE,
	num_files: 1,
	total_size: FRIEREN_SIZE,
	info_hash: FRIEREN_HASH.toUpperCase(),
	anidb_aid: 18886,
	seeders: 199,
	tvdbid: 424536,
	tmdbid: '209867',
	imdbid: null,
	tvdb_season: 2,
	files: [
		{
			id: 1360620,
			filename: `${FRIEREN_TITLE}.mkv`,
			size: FRIEREN_SIZE,
			attachments: [
				track(3310916, 'd8d', { format: 'ASS', language_code: 'ita', name: 'CR', forced: false }),
				track(3370854, 'd83', { format: 'ASS', language_code: 'eng', name: 'CR', default: true }),
				track(3177339, 'd84', { format: 'ASS', language_code: 'por', name: 'Brazilian_CR' }),
				{ id: 9, type: 'font', url: `${STORAGE}/font.xz` }
			]
		}
	]
};

const FRIEREN_ENTRY: AnimeToshoEntry = {
	id: FRIEREN_05.id,
	title: FRIEREN_05.title,
	num_files: 1,
	total_size: FRIEREN_SIZE,
	anidb_aid: 18886,
	seeders: 199
};

/** A short ASS file compressed with xz, as AnimeTosho stores its attachments. */
const ASS_XZ = Buffer.from(
	'/Td6WFoAAAFpIt42BMClAcYBIQEWAAAAAAAAAPdK89jgAMUAnV0ALZTIy0eJ8uvnJMnF5sIdLF9WSo1Zcg/H29vYspKuEMI9Dhby25JHCys0yWA+/Vreq8InxMPPnrZM7U838MGvb0BYC7YkB6mXC8ge7+y1uXXOIFwNU1eY3FuJGIzaK/3PuoKTCkzc4CuFbGHhK5ZAZADp6QqQGBp8Unxoy+jy3eiSyCFBHn8ROHCiwKr4Kx4I+fSFvskec7OKRegAAAAAAADIUKRRAAG9AcYBAAArJoUKPjANiwIAAAAAAVla',
	'base64'
);

function provider(): AnimeToshoProvider {
	return new AnimeToshoProvider({
		id: 'at',
		name: 'AnimeTosho',
		implementation: 'animetosho',
		enabled: true,
		priority: 10,
		requestsPerMinute: 30,
		consecutiveFailures: 0
	});
}

function episodeCriteria(overrides: Partial<SubtitleSearchCriteria> = {}): SubtitleSearchCriteria {
	return {
		title: 'Frieren: Beyond Journey’s End',
		seriesTitle: 'Frieren: Beyond Journey’s End',
		season: 2,
		episode: 5,
		tvdbId: 424536,
		languages: ['it'],
		isAnime: true,
		alternateTitles: ['Sousou no Frieren', '葬送のフリーレン'],
		...overrides
	};
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

/** Answer feed calls by their query; records the URLs. */
function mockFeed(answer: (params: URLSearchParams) => Response) {
	const calls: URL[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string) => {
			const url = new URL(input);
			calls.push(url);
			return answer(url.searchParams);
		})
	);
	return calls;
}

beforeEach(() => {
	clearAnimeToshoCache();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('trackLanguage and trackFormat', () => {
	it('maps ISO 639-2 codes, regional variants from the track name', () => {
		expect(trackLanguage({ language_code: 'ita', name: 'CR' })).toBe('it');
		expect(trackLanguage({ language_code: 'ger' })).toBe('de');
		expect(trackLanguage({ language_code: 'por', name: 'Brazilian_CR' })).toBe('pt-BR');
		expect(trackLanguage({ language_code: 'spa', name: 'Latin_America_CR' })).toBe('es-419');
		expect(trackLanguage({ language_code: 'spa', name: 'CR' })).toBe('es');
		expect(trackLanguage({ language_code: 'chi', name: 'Traditional_CR' })).toBe('zh-Hant');
		expect(trackLanguage({ language_code: 'chi', name: 'Simplified_CR' })).toBe('zh-Hans');
		expect(trackLanguage({ language_code: 'und' })).toBeNull();
		expect(trackLanguage({})).toBeNull();
	});

	it('keeps text formats only', () => {
		expect(trackFormat('ASS')).toBe('ass');
		expect(trackFormat('SubRip')).toBe('srt');
		expect(trackFormat('PGS')).toBeNull();
		expect(trackFormat(undefined)).toBeNull();
	});
});

describe('classifyRelease', () => {
	it('reads the anime-style episode number', () => {
		expect(classifyRelease(FRIEREN_TITLE, 2, 5)).toBe('episode');
		expect(classifyRelease(FRIEREN_TITLE, 2, 6)).toBeNull();
	});

	it('reads SxxEyy and season packs', () => {
		const ember =
			'[EMBER] Frieren: Beyond Journey’s End S02E06 [1080p] [Dual Audio HEVC WEBRip DDP]';
		expect(classifyRelease(ember, 2, 6)).toBe('episode');
		expect(classifyRelease(ember, 1, 6)).toBeNull();
		const pack =
			'[Ironclad] Sousou no Frieren - S02 [WEB.1080p.AV1] | Frieren (Multi-Audio, Multi-Subs)';
		expect(classifyRelease(pack, 2, 6)).toBe('batch');
		expect(classifyRelease(pack, 1, 6)).toBeNull();
	});

	it('reads the anime "Season 2 - 05" naming as an episode, not a range of seasons', () => {
		const lastLight =
			'[LastLight] Yofukashi no Uta Season 2 - 05 [WebRip 1080p AV1 Multi-Subs Alicia].mkv';
		expect(classifyRelease(lastLight, 2, 5)).toBe('episode');
		expect(classifyRelease(lastLight, 2, 6)).toBeNull();
		expect(classifyRelease(lastLight, 5, 5)).toBeNull();
		expect(classifyRelease('[Group] Oshi no Ko 3rd Season - 11v2 [1080p].mkv', 3, 11)).toBe(
			'episode'
		);
		expect(classifyRelease('[Group] Title S2 - 05 (1080p).mkv', 2, 5)).toBe('episode');
		// A season pack and a real range of seasons are still packs.
		expect(classifyRelease('[DB] Yofukashi no Uta Season 2 [BD1080p]', 2, 5)).toBe('batch');
		expect(classifyRelease('[DB] Yofukashi no Uta Season 1-3 [BD1080p]', 2, 5)).toBe('batch');
		expect(classifyRelease('[DB] Yofukashi no Uta Season 1-3 [BD1080p]', 4, 5)).toBeNull();
	});

	it('takes every release for a movie', () => {
		expect(classifyRelease('[Group] Some Movie [1080p]', undefined, undefined)).toBe('episode');
	});
});

describe('releaseMatchesIds', () => {
	it('compares the TVDB id and season for an episode', () => {
		expect(releaseMatchesIds(FRIEREN_05, { tvdbId: 424536, season: 2 })).toBe(true);
		expect(releaseMatchesIds(FRIEREN_05, { tvdbId: 424536, season: 1 })).toBe(false);
		expect(releaseMatchesIds(FRIEREN_05, { tvdbId: 1, season: 2 })).toBe(false);
	});

	it('compares the TMDB id, served as a string', () => {
		expect(releaseMatchesIds(FRIEREN_05, { tmdbId: 209867 })).toBe(true);
		expect(releaseMatchesIds(FRIEREN_05, { tmdbId: 1 })).toBe(false);
	});

	it('cannot tell without ids', () => {
		expect(
			releaseMatchesIds({ ...FRIEREN_05, tvdbid: null, tmdbid: null }, { tvdbId: 1, season: 2 })
		).toBeNull();
	});
});

describe('titleWordsIn', () => {
	it('needs every word of the title, ignoring punctuation and case', () => {
		expect(titleWordsIn(FRIEREN_TITLE, 'Sousou no Frieren')).toBe(true);
		expect(titleWordsIn(FRIEREN_TITLE, 'Frieren: Beyond Journey’s End')).toBe(false);
	});
});

describe('pickFiles', () => {
	const batch: AnimeToshoTorrent = {
		...FRIEREN_05,
		id: 1,
		num_files: 3,
		files: [4, 5, 6].map((episode) => ({
			id: episode,
			filename: `[DB] Sousou no Frieren 2nd Season - 0${episode} [1080p].mkv`,
			size: 1000 + episode,
			attachments: FRIEREN_05.files[0].attachments
		}))
	};

	it('takes the file of the same size as the library file, as an exact match', () => {
		const picks = pickFiles(batch, { season: 2, episode: 4, fileSize: 1005 }, false);
		expect(picks).toHaveLength(1);
		expect(picks[0].file.id).toBe(5);
		expect(picks[0].exact).toBe(true);
	});

	it('takes the only file of a release found by its hash, as an exact match', () => {
		const picks = pickFiles(FRIEREN_05, { season: 2, episode: 5, fileSize: 1 }, true);
		expect(picks[0].exact).toBe(true);
	});

	it('otherwise takes the episode file of a batch', () => {
		const picks = pickFiles(batch, { season: 2, episode: 6 }, false);
		expect(picks.map((pick) => [pick.file.id, pick.exact])).toEqual([[6, false]]);
		expect(pickFiles(batch, { season: 2, episode: 9 }, false)).toEqual([]);
	});
});

describe('AnimeToshoProvider.search', () => {
	it('is for anime only', async () => {
		const calls = mockFeed(() => json([]));
		const tosho = provider();

		expect(tosho.canSearch(episodeCriteria({ isAnime: false }))).toBe(false);
		expect(tosho.canSearch(episodeCriteria())).toBe(true);
		expect(await tosho.search(episodeCriteria({ isAnime: undefined }))).toEqual([]);
		expect(calls).toHaveLength(0);
	});

	it('finds the release by its torrent hash: its tracks are the file’s own', async () => {
		const calls = mockFeed((params) =>
			params.get('btih') === FRIEREN_HASH ? json(FRIEREN_05) : json({ error: 'x' }, 404)
		);

		const results = await provider().search(
			episodeCriteria({ infoHash: FRIEREN_HASH.toUpperCase(), languages: ['it', 'pt-BR'] })
		);

		expect(calls).toHaveLength(1);
		expect(results.map((result) => result.language).sort()).toEqual(['it', 'pt-BR']);
		const italian = results.find((result) => result.language === 'it')!;
		expect(italian).toMatchObject({
			providerSubtitleId: `${STORAGE}/d8d.xz?filename=track.ass`,
			format: 'ass',
			isHashMatch: true,
			matchScore: 100,
			isForced: false,
			uploader: 'Erai-raws',
			pageLink: 'https://animetosho.net/view/593368'
		});
		// The library's own file: no release name for the episode check to misread.
		expect(italian.releaseName).toBeUndefined();
	});

	it('falls back to a title search when the hash is unknown, and checks the ids', async () => {
		const calls = mockFeed((params) => {
			if (params.get('btih')) return json({ error: 'Requested torrent not found' }, 404);
			if (params.get('q') === 'Sousou no Frieren 05') {
				return json([
					FRIEREN_ENTRY,
					{ ...FRIEREN_ENTRY, id: 77, title: '[X] Sousou no Frieren - 04 [1080p]' }
				]);
			}
			if (params.get('id') === String(FRIEREN_05.id)) return json(FRIEREN_05);
			return json([]);
		});

		const results = await provider().search(episodeCriteria({ infoHash: 'ffff' }));

		expect(calls.map((url) => url.searchParams.get('q')).filter(Boolean)).toEqual([
			'Frieren: Beyond Journey’s End 05',
			'Sousou no Frieren 05'
		]);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ language: 'it', isHashMatch: false });
		expect(results[0].releaseName).toBe(FRIEREN_TITLE);
	});

	it('counts a release of the same size as the library file as exact', async () => {
		mockFeed((params) => {
			if (params.get('q')) return json([FRIEREN_ENTRY]);
			if (params.get('id')) return json(FRIEREN_05);
			return json([]);
		});

		const results = await provider().search(episodeCriteria({ fileSize: FRIEREN_SIZE }));

		expect(results[0]).toMatchObject({ isHashMatch: true, releaseName: undefined });
	});

	it('skips a release whose ids name another show or season', async () => {
		mockFeed((params) => {
			if (params.get('q')) return json([FRIEREN_ENTRY]);
			if (params.get('id')) return json({ ...FRIEREN_05, tvdb_season: 1 });
			return json([]);
		});

		expect(await provider().search(episodeCriteria())).toEqual([]);
	});

	it('maps a rate limit to TooManyRequests', async () => {
		mockFeed(() => new Response('slow down', { status: 429 }));

		await expect(provider().search(episodeCriteria())).rejects.toBeInstanceOf(TooManyRequests);
	});

	it('waits 120 s for a slow feed, even when the search service asks for 30 s', async () => {
		vi.useFakeTimers();
		try {
			// A feed that never answers: only the timeout's abort ends the request.
			vi.stubGlobal(
				'fetch',
				vi.fn(
					(_input: string, init: RequestInit) =>
						new Promise<Response>((_resolve, reject) => {
							init.signal!.addEventListener('abort', () =>
								reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
							);
						})
				)
			);

			let settled = false;
			const search = provider()
				.search(episodeCriteria(), { timeout: 30000 })
				.finally(() => (settled = true));
			const outcome = expect(search).rejects.toThrow(
				`Request timed out after ${REQUEST_TIMEOUT_MS}ms`
			);

			await vi.advanceTimersByTimeAsync(30_001);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
			await outcome;
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('AnimeToshoProvider.download', () => {
	it('decompresses the xz attachment', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(ASS_XZ, { status: 200 }))
		);

		const content = await provider().download({
			providerId: 'at',
			providerName: 'AnimeTosho',
			providerSubtitleId: `${STORAGE}/d8d.xz?filename=track.ass`,
			language: 'it',
			title: FRIEREN_TITLE,
			isForced: false,
			isHearingImpaired: false,
			format: 'ass',
			isHashMatch: true,
			matchScore: 100
		});

		expect(content.toString('utf8').startsWith('[Script Info]')).toBe(true);
	});

	it('refuses a URL outside AnimeTosho', async () => {
		vi.stubGlobal('fetch', vi.fn());

		await expect(
			provider().download({
				providerId: 'at',
				providerName: 'AnimeTosho',
				providerSubtitleId: 'https://example.com/x.xz',
				language: 'it',
				title: 't',
				isForced: false,
				isHearingImpaired: false,
				format: 'ass',
				isHashMatch: false,
				matchScore: 0
			})
		).rejects.toThrow(/Not an AnimeTosho/);
	});
});

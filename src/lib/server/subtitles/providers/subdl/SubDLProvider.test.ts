import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	SubDLProvider,
	subdlDownloadUrl,
	subdlEntryCoversEpisode,
	subdlSubtitleId
} from './SubDLProvider';
import type { SubDLSubtitle } from './types';
import { selectSubtitleZipEntry } from '../../subtitle-content';
import type { SubtitleSearchCriteria, SubtitleSearchResult } from '../../types';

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

const API_KEY = 'test-subdl-key-0123456789';

function provider(): SubDLProvider {
	return new SubDLProvider({
		id: 'subdl-1',
		name: 'SubDL',
		implementation: 'subdl',
		enabled: true,
		priority: 25,
		requestsPerMinute: 30,
		consecutiveFailures: 0,
		apiKey: API_KEY
	});
}

function entry(overrides: Partial<SubDLSubtitle>): SubDLSubtitle {
	return {
		release_name: 'Call of the Night - S01E08.WEB-DL',
		name: 'SUBDL::subtitle-8.zip',
		lang: 'english',
		url: `/subtitle/1-8.zip?api_key=${API_KEY}`,
		season: 1,
		episode: 8,
		hi: false,
		...overrides
	};
}

/**
 * The entry SubDL returned for every episode query of Call of the Night
 * S01E07-E13 on 2026-12-16: one zip holding
 * `Call of the Night - S01E01.English[SDH].srt`.
 */
const episodeOneEntry = entry({
	release_name: 'Call of the Night - S01E01',
	name: 'SUBDL::call-of-the-night-s01e01.zip',
	url: `/subtitle/3735348-8657085.zip?api_key=${API_KEY}`,
	episode: 1,
	hi: true
});

const episodeCriteria: SubtitleSearchCriteria = {
	title: 'Call of the Night',
	seriesTitle: 'Call of the Night',
	imdbId: 'tt14039802',
	season: 1,
	episode: 8,
	languages: ['en']
};

function stubFetch(body: unknown): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('subdlEntryCoversEpisode', () => {
	it('drops an entry whose episode field names another episode', () => {
		expect(subdlEntryCoversEpisode(episodeOneEntry, 1, 8)).toBe(false);
		expect(subdlEntryCoversEpisode(episodeOneEntry, 1, 1)).toBe(true);
	});

	it('drops an entry whose names carry another episode when the fields are empty', () => {
		const unnumbered = { ...episodeOneEntry, season: null, episode: null };

		expect(subdlEntryCoversEpisode(unnumbered, 1, 8)).toBe(false);
		expect(subdlEntryCoversEpisode(unnumbered, 1, 1)).toBe(true);
	});

	it('drops an entry of another season', () => {
		expect(subdlEntryCoversEpisode(entry({ season: 2, episode: 8 }), 1, 8)).toBe(false);
	});

	it('keeps season packs and ranges that include the episode', () => {
		const pack = entry({
			release_name: 'Call of the Night S01 Complete',
			episode: null,
			full_season: true
		});
		const range = entry({
			release_name: 'Call of the Night S01E07-E13',
			episode: null,
			episode_from: 7,
			episode_end: 13
		});

		expect(subdlEntryCoversEpisode(pack, 1, 8)).toBe(true);
		expect(subdlEntryCoversEpisode(range, 1, 8)).toBe(true);
		expect(subdlEntryCoversEpisode(range, 1, 3)).toBe(false);
	});

	it('keeps an entry that says nothing about its episode', () => {
		const silent = entry({
			release_name: 'Call of the Night WEB-DL',
			name: 'SUBDL::call-of-the-night.zip',
			season: null,
			episode: null
		});

		expect(subdlEntryCoversEpisode(silent, 1, 8)).toBe(true);
	});
});

describe('subdlSubtitleId / subdlDownloadUrl', () => {
	it('stores the download path without the api key', () => {
		expect(subdlSubtitleId(`/subtitle/3735348-8657085.zip?api_key=${API_KEY}`)).toBe(
			'/subtitle/3735348-8657085.zip'
		);
		expect(subdlSubtitleId(`https://dl.subdl.com/subtitle/1-2.zip?api_key=${API_KEY}`)).toBe(
			'/subtitle/1-2.zip'
		);
	});

	it('adds the configured key at download time, replacing a key stored in a legacy id', () => {
		expect(subdlDownloadUrl('/subtitle/1-2.zip', API_KEY)).toBe(
			`https://dl.subdl.com/subtitle/1-2.zip?api_key=${API_KEY}`
		);
		expect(subdlDownloadUrl('/subtitle/1-2.zip?api_key=old-key', API_KEY)).toBe(
			`https://dl.subdl.com/subtitle/1-2.zip?api_key=${API_KEY}`
		);
	});

	it('never sends the key to another host', () => {
		const url = subdlDownloadUrl('https://mirror.example/subtitle/1-2.zip?api_key=old', API_KEY);

		expect(url).toBe('https://mirror.example/subtitle/1-2.zip');
	});
});

describe('SubDLProvider.search', () => {
	it('returns only entries for the requested episode, with key-free ids', async () => {
		const wanted = entry({});
		const pack = entry({
			release_name: 'Call of the Night S01 Complete',
			url: `/subtitle/9-9.zip?api_key=${API_KEY}`,
			episode: null,
			full_season: true
		});
		stubFetch({ status: true, subtitles: [episodeOneEntry, wanted, pack] });

		const results = await provider().search(episodeCriteria);

		expect(results.map((r) => r.providerSubtitleId).sort()).toEqual([
			'/subtitle/1-8.zip',
			'/subtitle/9-9.zip'
		]);
		expect(JSON.stringify(results)).not.toContain(API_KEY);
	});

	it('does not filter movie searches by episode', async () => {
		stubFetch({ status: true, subtitles: [entry({ season: null, episode: null })] });

		const results = await provider().search({
			title: 'Some Movie',
			imdbId: 'tt0000001',
			languages: ['en']
		});

		expect(results).toHaveLength(1);
		expect(results[0].providerSubtitleId).toBe('/subtitle/1-8.zip');
	});
});

describe('SubDLProvider.download', () => {
	it('fetches the stored path with the configured key', async () => {
		const fetchMock = vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4])));
		vi.stubGlobal('fetch', fetchMock);

		await provider().download({
			providerSubtitleId: '/subtitle/1-8.zip'
		} as SubtitleSearchResult);

		expect(fetchMock).toHaveBeenCalledWith(
			`https://dl.subdl.com/subtitle/1-8.zip?api_key=${API_KEY}`,
			expect.anything()
		);
	});
});

describe('zip selection for the 2026-12-16 archive', () => {
	it('refuses the S01E01 entry for S01E08', () => {
		const zipEntry = {
			entryName: 'Call of the Night - S01E01.English[SDH].srt',
			isDirectory: false,
			getData: () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nhi\n')
		};

		expect(() =>
			selectSubtitleZipEntry([zipEntry], {
				language: 'en',
				isHearingImpaired: true,
				videoFileName:
					'Call of the Night - Il richiamo della notte (2022) - S01E08 - 008 - 8th Night All of Us [WEB-DL-1080p][8bit][x265][DD+ 2.0]-Usagi.mkv',
				season: 1,
				episodes: [8]
			})
		).toThrow(/no entry for S01E08/);
	});
});

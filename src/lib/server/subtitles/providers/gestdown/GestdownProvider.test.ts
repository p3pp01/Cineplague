import { afterEach, describe, expect, it, vi } from 'vitest';

import { GestdownProvider, pickShow, SUBVAULT_API_HOSTS } from './GestdownProvider';
import type { GestdownShow } from './types';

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

/** `/shows/search/The%20Office` on api.subvault.tv, 2026-12-18. */
const OFFICE_SHOWS: GestdownShow[] = [
	{ id: 'uk', name: 'The Office (UK)', tvDbId: 78107, tmdbId: 2996 },
	{ id: 'us', name: 'The Office (US)', tvDbId: 73244, tmdbId: 2316 },
	{ id: 'au', name: 'The Office (AU)', tvDbId: 453455, tmdbId: 256480 }
];

/** `/shows/{id}/2/Italian`, trimmed to one episode with one subtitle. */
const SEASON = {
	episodes: [
		{
			season: 2,
			number: 1,
			title: 'The dundies',
			show: 'The Office (US)',
			subtitles: [
				{
					subtitleId: '2rkvuC90Ffu1T0oM7xQyLp',
					version: 'HDTV',
					completed: true,
					hearingImpaired: false,
					corrected: true,
					hd: false,
					downloadUri: '/subtitles/download/2rkvuC90Ffu1T0oM7xQyLp',
					language: 'Italian',
					downloadCount: 140,
					source: 'Addic7ed',
					release: null
				}
			]
		}
	],
	seasonPacks: []
};

function provider(): GestdownProvider {
	return new GestdownProvider({
		id: 'p1',
		name: 'Subvault',
		implementation: 'gestdown',
		enabled: true,
		priority: 25,
		requestsPerMinute: 60,
		consecutiveFailures: 0
	});
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('pickShow', () => {
	it('prefers the show carrying the series TVDB id over the first result', () => {
		expect(pickShow(OFFICE_SHOWS, { title: 'The Office', tvdbId: 73244 })?.id).toBe('us');
	});

	it('falls back to the TMDB id', () => {
		expect(pickShow(OFFICE_SHOWS, { title: 'The Office', tmdbId: 256480 })?.id).toBe('au');
	});

	it('then to an exact name match, punctuation aside', () => {
		expect(pickShow(OFFICE_SHOWS, { title: 'x', seriesTitle: 'The Office US' })?.id).toBe('us');
	});

	it('then to the first result, and to null when there is none', () => {
		expect(pickShow(OFFICE_SHOWS, { title: 'The Office' })?.id).toBe('uk');
		expect(pickShow([], { title: 'The Office' })).toBeNull();
	});
});

describe('GestdownProvider (Subvault)', () => {
	it('calls api.subvault.tv first and finds the series by its TVDB id', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url.endsWith('/shows/external/tvdb/73244')) return json({ shows: [OFFICE_SHOWS[1]] });
			if (url.endsWith('/shows/us/2/italian')) return json(SEASON);
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetchMock);

		const results = await provider().search({
			title: 'The Dundies',
			seriesTitle: 'The Office',
			tvdbId: 73244,
			season: 2,
			episode: 1,
			languages: ['it']
		});

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			`${SUBVAULT_API_HOSTS[0]}/shows/external/tvdb/73244`,
			`${SUBVAULT_API_HOSTS[0]}/shows/us/2/italian`
		]);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			language: 'it',
			providerSubtitleId: '/subtitles/download/2rkvuC90Ffu1T0oM7xQyLp',
			releaseName: 'HDTV'
		});
	});

	it('falls back to api.gestdown.info when api.subvault.tv cannot be reached', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url.startsWith(SUBVAULT_API_HOSTS[0])) throw new TypeError('fetch failed');
			return new Response('1\n00:00:01,000 --> 00:00:02,000\nCiao\n', { status: 200 });
		});
		vi.stubGlobal('fetch', fetchMock);

		const content = await provider().download({
			providerId: 'p1',
			providerName: 'Subvault',
			providerSubtitleId: '/subtitles/download/abc',
			language: 'it',
			title: 'x',
			isForced: false,
			isHearingImpaired: false,
			format: 'srt',
			isHashMatch: false,
			matchScore: 0
		});

		expect(content.toString()).toContain('Ciao');
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			`${SUBVAULT_API_HOSTS[0]}/subtitles/download/abc`,
			`${SUBVAULT_API_HOSTS[1]}/subtitles/download/abc`
		]);
	});

	it('also moves on after a 5xx, but takes a 404 as the answer', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url.startsWith(SUBVAULT_API_HOSTS[0])) return json({}, 503);
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetchMock);

		const results = await provider().search({
			title: 'Nothing',
			season: 1,
			episode: 1,
			languages: ['it']
		});

		expect(results).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

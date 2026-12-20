/**
 * Subvault (formerly Gestdown) Provider Implementation
 *
 * Subvault is a TV subtitle database that proxies Addic7ed. Gestdown renamed
 * itself Subvault in 2026; the v4 JSON API is the same on both hosts
 * (checked 2026-12-18), so the provider calls api.subvault.tv and falls back to
 * api.gestdown.info while that host still answers. The implementation id stays
 * `gestdown`: saved provider rows carry it.
 *
 * Features: JSON API, TV shows only, good European language coverage.
 */

import {
	BaseSubtitleProvider,
	DEFAULT_CAPABILITIES,
	type ProviderCapabilities
} from '../BaseProvider';
import type {
	SubtitleSearchCriteria,
	SubtitleSearchResult,
	ProviderSearchOptions,
	LanguageCode
} from '../../types';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });
import {
	TooManyRequests,
	ServiceUnavailable,
	TimeoutError,
	ConnectionError
} from '../../errors/ProviderErrors';
import {
	GESTDOWN_LANGUAGES,
	GESTDOWN_LANGUAGE_REVERSE,
	type GestdownShowResponse,
	type GestdownSeasonResponse,
	type GestdownSubtitle,
	type GestdownShow
} from './types';
import { readSubtitleResponse } from '../../download-limits.js';

/** API hosts, tried in order: the new name first, the old one as a fallback. */
export const SUBVAULT_API_HOSTS = ['https://api.subvault.tv', 'https://api.gestdown.info'] as const;

/** Lower-case a show name and drop punctuation, so `The Office (US)` ≈ `the office us`. */
function normalizeShowName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

/**
 * Pick the show a search meant. The API orders results by its own relevance,
 * so `shows[0]` for "The Office" is the UK series even when the library holds
 * the US one: prefer the result carrying the series' TVDB or TMDB id, then an
 * exact name match, and only then the first result.
 */
export function pickShow(
	shows: GestdownShow[],
	criteria: Pick<SubtitleSearchCriteria, 'tvdbId' | 'tmdbId' | 'seriesTitle' | 'title'>
): GestdownShow | null {
	if (shows.length === 0) return null;

	if (criteria.tvdbId) {
		const byTvdb = shows.find((show) => show.tvDbId === criteria.tvdbId);
		if (byTvdb) return byTvdb;
	}
	if (criteria.tmdbId) {
		const byTmdb = shows.find((show) => show.tmdbId === criteria.tmdbId);
		if (byTmdb) return byTmdb;
	}

	const wanted = normalizeShowName(criteria.seriesTitle || criteria.title);
	const byName = shows.find((show) => normalizeShowName(show.name) === wanted);
	return byName ?? shows[0];
}

export class GestdownProvider extends BaseSubtitleProvider {
	// Parses hearingImpaired per search result.
	protected override _capabilities: ProviderCapabilities = {
		...DEFAULT_CAPABILITIES,
		hearingImpairedVerifiable: true
	};
	get implementation(): string {
		return 'gestdown';
	}

	get supportedLanguages(): LanguageCode[] {
		return Object.keys(GESTDOWN_LANGUAGES);
	}

	get supportsHashSearch(): boolean {
		return false;
	}

	/**
	 * Gestdown only supports TV shows - check criteria
	 */
	canSearch(criteria: SubtitleSearchCriteria): boolean {
		if (criteria.season === undefined) {
			return false;
		}
		return super.canSearch(criteria);
	}

	/**
	 * Search for subtitles on Gestdown
	 */
	async search(
		criteria: SubtitleSearchCriteria,
		options?: ProviderSearchOptions
	): Promise<SubtitleSearchResult[]> {
		if (criteria.season === undefined) {
			return [];
		}

		try {
			const results: SubtitleSearchResult[] = [];

			const show = await this.findShow(criteria, options?.timeout);
			if (!show) {
				logger.debug(
					{
						title: criteria.seriesTitle || criteria.title
					},
					'[Gestdown] Show not found'
				);
				return results;
			}

			const requestedLangs = criteria.languages.filter((lang) => GESTDOWN_LANGUAGES[lang]);

			for (const langCode of requestedLangs) {
				const gestdownLang = GESTDOWN_LANGUAGES[langCode];
				if (!gestdownLang) continue;

				try {
					const seasonData = await this.fetchSeason(
						show.id,
						criteria.season,
						gestdownLang,
						options?.timeout
					);

					if (!seasonData.episodes) continue;

					for (const episode of seasonData.episodes) {
						if (criteria.episode !== undefined && episode.number !== criteria.episode) {
							continue;
						}

						for (const sub of episode.subtitles) {
							if (!sub.completed) continue;

							const isoLang =
								GESTDOWN_LANGUAGE_REVERSE[sub.language.toLowerCase()] ||
								this.normalizeLanguage(sub.language);

							const episodeLabel = criteria.episode
								? `S${criteria.season.toString().padStart(2, '0')}E${criteria.episode.toString().padStart(2, '0')}`
								: `Season ${criteria.season}`;

							results.push({
								providerId: this.id,
								providerName: this.name,
								providerSubtitleId: sub.downloadUri,

								language: isoLang,
								title: `${criteria.seriesTitle || criteria.title} ${episodeLabel}`,
								releaseName: sub.version || sub.release || undefined,

								isForced: false,
								isHearingImpaired: sub.hearingImpaired || false,
								format: 'srt',

								isHashMatch: false,
								matchScore: this.calculateScore(sub),
								scoreBreakdown: {
									hashMatch: 0,
									titleMatch: 50,
									yearMatch: 0,
									releaseGroupMatch: sub.version ? 15 : 0,
									sourceMatch: sub.hd ? 10 : 0,
									codecMatch: 0,
									hiPenalty: 0,
									forcedBonus: 0
								},

								downloadCount: sub.downloadCount,
								uploader: sub.source
							});
						}
					}
				} catch (error) {
					logger.warn(
						{
							langCode,
							error: error instanceof Error ? error.message : 'Unknown error'
						},
						'[Gestdown] Failed to fetch language season'
					);
				}
			}

			results.sort((a, b) => (b.downloadCount || 0) - (a.downloadCount || 0));

			const maxResults = options?.maxResults || 25;
			const limited = results.slice(0, maxResults);

			this.logSearch(criteria, limited.length);
			return limited;
		} catch (error) {
			this.logError('search', error);
			throw error;
		}
	}

	/**
	 * Download a subtitle file
	 */
	async download(result: SubtitleSearchResult): Promise<Buffer> {
		try {
			const response = result.providerSubtitleId.startsWith('http')
				? await this.fetchWithTimeout(result.providerSubtitleId, {
						timeout: 30000,
						headers: { 'User-Agent': 'Cinephage/1.0', Accept: '*/*' }
					})
				: await this.request(result.providerSubtitleId, 30000, '*/*');

			if (!response.ok) {
				this.handleErrorResponse(response);
			}

			return await readSubtitleResponse(response);
		} catch (error) {
			this.logError('download', error);
			throw error;
		}
	}

	/**
	 * Test provider connectivity
	 */
	async test(): Promise<{ success: boolean; message: string; responseTime: number }> {
		const startTime = Date.now();
		try {
			const response = await this.request('/shows/search/test', 10000);

			if (!response.ok && response.status !== 404) {
				throw new Error(`API returned ${response.status}`);
			}

			const responseTime = Date.now() - startTime;
			logger.info('[Gestdown] Provider test successful');
			return { success: true, message: 'Connection successful', responseTime };
		} catch (error) {
			const responseTime = Date.now() - startTime;
			this.logError('test', error);
			return {
				success: false,
				message: error instanceof Error ? error.message : 'Unknown error',
				responseTime
			};
		}
	}

	/**
	 * Find the series: by its TVDB id when known (`/shows/external/tvdb/{id}`),
	 * otherwise by title, choosing among the matches with `pickShow`.
	 */
	private async findShow(
		criteria: SubtitleSearchCriteria,
		timeout?: number
	): Promise<GestdownShow | null> {
		if (criteria.tvdbId) {
			const byId = await this.fetchShows(`/shows/external/tvdb/${criteria.tvdbId}`, timeout);
			const show = pickShow(byId, criteria);
			if (show) {
				logger.debug(
					{ tvdbId: criteria.tvdbId, matchedShow: show.name, showId: show.id },
					'[Gestdown] Found show by TVDB id'
				);
				return show;
			}
		}

		const showTitle = criteria.seriesTitle || criteria.title;
		const shows = await this.fetchShows(`/shows/search/${encodeURIComponent(showTitle)}`, timeout);
		const bestMatch = pickShow(shows, criteria);
		if (!bestMatch) return null;

		logger.debug(
			{
				searchTitle: showTitle,
				matchedShow: bestMatch.name,
				showId: bestMatch.id
			},
			'[Gestdown] Found show'
		);

		return bestMatch;
	}

	/** GET a `{ shows: [...] }` endpoint; a 404 means no show. */
	private async fetchShows(path: string, timeout?: number): Promise<GestdownShow[]> {
		const response = await this.request(path, timeout || 15000);
		if (!response.ok) {
			if (response.status === 404) return [];
			this.handleErrorResponse(response);
		}
		const data: GestdownShowResponse = await response.json();
		return data.shows || [];
	}

	/**
	 * GET a path on the API, trying each host in `SUBVAULT_API_HOSTS` in turn.
	 * A host that cannot be reached (connection error, timeout) or answers with
	 * a 5xx hands over to the next; any other answer, including a 404, is the
	 * API's and is returned as is.
	 */
	private async request(
		path: string,
		timeout: number,
		accept = 'application/json'
	): Promise<Response> {
		let lastError: unknown;
		for (const [index, host] of SUBVAULT_API_HOSTS.entries()) {
			const isLast = index === SUBVAULT_API_HOSTS.length - 1;
			try {
				const response = await this.fetchWithTimeout(`${host}${path}`, {
					timeout,
					headers: { Accept: accept, 'User-Agent': 'Cinephage/1.0' }
				});
				if (response.status >= 500 && !isLast) {
					logger.debug(
						{ host, status: response.status },
						'[Gestdown] Host failed, trying the next'
					);
					continue;
				}
				return response;
			} catch (error) {
				lastError = error;
				const unreachable = error instanceof ConnectionError || error instanceof TimeoutError;
				if (!unreachable || isLast) throw error;
				logger.debug(
					{ host, error: error instanceof Error ? error.message : String(error) },
					'[Gestdown] Host unreachable, trying the next'
				);
			}
		}
		throw lastError;
	}

	/**
	 * Fetch all subtitles for a season/language using v4 API
	 * GET /shows/{showId}/{seasonNumber}/{language}
	 */
	private async fetchSeason(
		showId: string,
		season: number,
		gestdownLanguage: string,
		timeout?: number
	): Promise<GestdownSeasonResponse> {
		const response = await this.request(
			`/shows/${showId}/${season}/${gestdownLanguage}`,
			timeout || 15000
		);

		if (!response.ok) {
			if (response.status === 404) {
				return { episodes: [], seasonPacks: [] };
			}
			this.handleErrorResponse(response);
		}

		return (await response.json()) as GestdownSeasonResponse;
	}

	/**
	 * Handle HTTP error responses with typed exceptions
	 */
	private handleErrorResponse(response: Response): never {
		switch (response.status) {
			case 429: {
				const retryAfter = response.headers.get('retry-after');
				throw new TooManyRequests('gestdown', retryAfter ? parseInt(retryAfter) : undefined);
			}
			case 500:
			case 502:
			case 503:
			case 504:
				throw new ServiceUnavailable('gestdown');
			default:
				throw new Error(`API request failed: ${response.status}`);
		}
	}

	/**
	 * Calculate match score
	 */
	private calculateScore(sub: GestdownSubtitle): number {
		let score = 50;

		if (sub.completed) {
			score += 20;
		}

		if (sub.hd) {
			score += 10;
		}

		if (sub.downloadCount) {
			score += Math.min(sub.downloadCount / 100, 15);
		}

		return Math.round(score);
	}
}

/**
 * SubSource Provider Implementation
 *
 * SubSource (subsource.net) is the successor of Subscene, with an official
 * REST API behind a free API key (`X-API-Key` header). Checked 2026-12-18:
 *
 *   GET /movies/search?searchType=imdb&imdb=tt…[&season=N]   title lookup by IMDb id
 *   GET /movies/search?searchType=text&q=…[&season=N]        title lookup by name
 *   GET /subtitles?movieId=…&language=italian,english&limit=100&page=N
 *   GET /subtitles/{subtitleId}/download                      ZIP, sometimes RAR
 *
 * A series has one title per season, so the season is part of the lookup.
 * The `/subtitles` endpoint ignores season/episode filters: every subtitle of
 * the season comes back and the episode is told apart here, from each
 * subtitle's release names.
 *
 * Quota per key: 60 requests a minute, 1,800 an hour, 7,200 a day, announced
 * in `X-RateLimit-*` headers on every answer. A 429 carries the reset time.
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
import {
	TooManyRequests,
	ServiceUnavailable,
	AuthenticationError,
	ConfigurationError,
	ParseResponseError
} from '../../errors/ProviderErrors';
import { extractEpisode } from '#lib/server/indexers/parser/patterns/episode.js';
import {
	SUBSOURCE_LANGUAGES,
	SUBSOURCE_LANGUAGE_REVERSE,
	type SubSourceResponse,
	type SubSourceSubtitle,
	type SubSourceTitle
} from './types';
import { readSubtitleResponse } from '../../download-limits.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

const API_BASE_URL = 'https://api.subsource.net/api/v1';
const SITE_URL = 'https://subsource.net';
const USER_AGENT = 'Cinephage/1.0';

/** The API's page size cap. */
const PAGE_SIZE = 100;
/** Pages read per search; a season with more than 300 subtitles keeps its newest. */
const MAX_PAGES = 3;

/** A found title id is stable: cache it, so every episode of a season costs one lookup. */
const TITLE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const titleCache = new Map<string, { at: number; movieId: number }>();

/** How a subtitle's release names relate to the wanted episode. */
export interface ReleaseMatch {
	/** `episode`: names the episode; `pack`: the whole season. */
	kind: 'episode' | 'pack';
	/** The release name that matched, used as the result's release name. */
	releaseName: string;
}

/**
 * Decide whether a subtitle is for the wanted episode, from its release names.
 *
 * A release name naming the episode (`S02E07`, `2x07`, or an anime-style
 * ` - 07` within the season's title) wins. Otherwise a season pack of the
 * wanted season (`S02`, `Season 2`) is kept: the download picks the episode's
 * file out of the archive. Names that point at another episode, or say nothing
 * about episodes at all, are dropped: a single file of an unknown episode would
 * otherwise be saved as this one.
 */
export function matchEpisodeRelease(
	releaseInfo: readonly string[],
	season: number,
	episode?: number
): ReleaseMatch | null {
	let pack: ReleaseMatch | null = null;

	for (const releaseName of releaseInfo) {
		const info = extractEpisode(releaseName)?.info;
		if (!info) continue;

		if (info.episodes?.length) {
			const releaseSeason = info.season ?? season;
			if (releaseSeason === season && (episode === undefined || info.episodes.includes(episode))) {
				return { kind: 'episode', releaseName };
			}
			continue;
		}

		if (info.absoluteEpisode !== undefined && info.season === undefined) {
			// The title is per season, so a bare number counts within it.
			if (episode === undefined || info.absoluteEpisode === episode) {
				return { kind: 'episode', releaseName };
			}
			continue;
		}

		if (info.isSeasonPack || info.isCompleteSeries) {
			const seasons = info.seasons ?? (info.season !== undefined ? [info.season] : []);
			if (seasons.length === 0 || seasons.includes(season)) {
				pack ??= { kind: 'pack', releaseName };
			}
		}
	}

	return pack;
}

/** Hearing-impaired: the flag, or a tag in the uploader's comment (Bazarr's rules). */
export function isHearingImpairedSubtitle(item: SubSourceSubtitle): boolean {
	if (item.hearingImpaired) return true;
	const comment = (item.commentary ?? '').toLowerCase();
	if (!comment) return false;
	const nonHi = [
		'hi remove',
		'non hi',
		'nonhi',
		'non-hi',
		'non-sdh',
		'non sdh',
		'nonsdh',
		'sdh remove'
	];
	if (nonHi.some((tag) => comment.includes(tag))) return false;
	const hi = [
		'_hi_',
		' hi ',
		'.hi.',
		'hi ',
		' hi',
		'sdh',
		'_cc_',
		' cc ',
		'.cc.',
		'closed caption'
	];
	return hi.some((tag) => comment.includes(tag));
}

/** Forced: the `foreignParts` flag, or "forced"/"foreign" in the uploader's comment. */
export function isForcedSubtitle(item: SubSourceSubtitle): boolean {
	if (item.foreignParts) return true;
	const comment = (item.commentary ?? '').toLowerCase();
	return comment.includes('forced') || comment.includes('foreign');
}

/** The SubSource name of a canonical tag, trying its base language too (`it-IT` → `italian`). */
export function subsourceLanguageName(tag: string): string | undefined {
	return SUBSOURCE_LANGUAGES[tag] ?? SUBSOURCE_LANGUAGES[tag.split('-')[0]];
}

function normalizeTitle(value: string): string {
	return value
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

export class SubSourceProvider extends BaseSubtitleProvider {
	// Parses the hearing-impaired flag per result.
	protected override _capabilities: ProviderCapabilities = {
		...DEFAULT_CAPABILITIES,
		hearingImpairedVerifiable: true
	};

	get implementation(): string {
		return 'subsource';
	}

	get supportedLanguages(): LanguageCode[] {
		return Object.keys(SUBSOURCE_LANGUAGES);
	}

	get supportsHashSearch(): boolean {
		return false;
	}

	async search(
		criteria: SubtitleSearchCriteria,
		options?: ProviderSearchOptions
	): Promise<SubtitleSearchResult[]> {
		const apiKey = this.config.apiKey;
		if (!apiKey) {
			throw new ConfigurationError('subsource', 'API key is required');
		}

		try {
			const languageNames = [
				...new Set(
					criteria.languages
						.map((language) => subsourceLanguageName(language))
						.filter((name): name is string => Boolean(name))
				)
			];
			if (languageNames.length === 0) return [];

			const timeout = options?.timeout || 20000;
			const movieId = await this.findTitleId(criteria, timeout);
			if (!movieId) {
				logger.debug(
					{ title: criteria.seriesTitle || criteria.title, imdbId: criteria.imdbId },
					'[SubSource] Title not found'
				);
				return [];
			}

			const items = await this.fetchSubtitles(movieId, languageNames, timeout);
			const isEpisode = criteria.season !== undefined;
			const results: SubtitleSearchResult[] = [];

			for (const item of items) {
				const language = SUBSOURCE_LANGUAGE_REVERSE[item.language?.toLowerCase()];
				if (!language) continue;

				let releaseName = item.releaseInfo?.[0];
				if (isEpisode) {
					const match = matchEpisodeRelease(
						item.releaseInfo ?? [],
						criteria.season!,
						criteria.episode
					);
					if (!match) continue;
					releaseName = match.releaseName;
				}

				results.push(this.toResult(item, language, releaseName, criteria));
			}

			const maxResults = options?.maxResults || 25;
			const limited = results.slice(0, maxResults);
			this.logSearch(criteria, limited.length);
			return limited;
		} catch (error) {
			this.logError('search', error);
			throw error;
		}
	}

	async download(result: SubtitleSearchResult): Promise<Buffer> {
		try {
			const response = await this.apiGet(
				`/subtitles/${encodeURIComponent(result.providerSubtitleId)}/download`,
				30000,
				'*/*'
			);
			// ZIP or RAR: the download service opens either archive.
			return await readSubtitleResponse(response);
		} catch (error) {
			this.logError('download', error);
			throw error;
		}
	}

	async test(): Promise<{ success: boolean; message: string; responseTime: number }> {
		const startTime = Date.now();
		try {
			if (!this.config.apiKey) {
				throw new ConfigurationError('subsource', 'API key is required');
			}
			// Inception: a title that has been on SubSource since Subscene.
			const response = await this.apiGet('/movies/search?searchType=imdb&imdb=tt1375666', 10000);
			await this.payload<SubSourceTitle[]>(response, 'test search');
			return {
				success: true,
				message: 'Connection successful',
				responseTime: Date.now() - startTime
			};
		} catch (error) {
			this.logError('test', error);
			return {
				success: false,
				message: error instanceof Error ? error.message : 'Unknown error',
				responseTime: Date.now() - startTime
			};
		}
	}

	/**
	 * The SubSource title id of the movie, or of the series' season: by IMDb id
	 * when known, by name otherwise (or when the IMDb id finds nothing).
	 */
	private async findTitleId(
		criteria: SubtitleSearchCriteria,
		timeout: number
	): Promise<number | null> {
		const season = criteria.season;
		const name = criteria.seriesTitle || criteria.title;
		const cacheKey = `${criteria.imdbId ?? normalizeTitle(name)}|${season ?? ''}|${criteria.year ?? ''}`;
		const cached = titleCache.get(cacheKey);
		if (cached && Date.now() - cached.at < TITLE_CACHE_TTL_MS) return cached.movieId;

		let movieId: number | null = null;
		if (criteria.imdbId) {
			const titles = await this.searchTitles(
				{ searchType: 'imdb', imdb: criteria.imdbId },
				season,
				timeout
			);
			movieId = this.pickTitle(titles, criteria, false);
		}
		if (!movieId) {
			const titles = await this.searchTitles(
				{ searchType: 'text', q: name.toLowerCase() },
				season,
				timeout
			);
			movieId = this.pickTitle(titles, criteria, true);
		}

		if (movieId) titleCache.set(cacheKey, { at: Date.now(), movieId });
		return movieId;
	}

	private async searchTitles(
		query: Record<string, string>,
		season: number | undefined,
		timeout: number
	): Promise<SubSourceTitle[]> {
		const params = new URLSearchParams(query);
		if (season !== undefined) params.set('season', String(season));
		const response = await this.apiGet(`/movies/search?${params.toString()}`, timeout);
		return (await this.payload<SubSourceTitle[]>(response, 'title search')) ?? [];
	}

	/**
	 * Choose among the titles a lookup returned. An IMDb lookup is trusted;
	 * a name lookup needs the name (or alternate name) and, for a movie, the
	 * year within one to agree. A series must be the wanted season.
	 */
	private pickTitle(
		titles: SubSourceTitle[],
		criteria: SubtitleSearchCriteria,
		byName: boolean
	): number | null {
		const isEpisode = criteria.season !== undefined;
		const wantedNames = [criteria.seriesTitle, criteria.title, criteria.originalTitle]
			.filter((value): value is string => Boolean(value))
			.map(normalizeTitle);

		const fits = titles.filter((title) => {
			if (isEpisode) {
				if (title.type === 'movie') return false;
				if (title.season != null && title.season !== criteria.season) return false;
			} else if (title.type !== 'movie') {
				return false;
			}
			if (!byName) return true;

			const names = [title.title, title.alternateTitle]
				.filter((value): value is string => Boolean(value))
				.map(normalizeTitle);
			if (!names.some((name) => wantedNames.includes(name))) return false;
			if (!isEpisode && criteria.year && title.releaseYear) {
				return Math.abs(title.releaseYear - criteria.year) <= 1;
			}
			return true;
		});

		return fits[0]?.movieId ?? null;
	}

	private async fetchSubtitles(
		movieId: number,
		languageNames: string[],
		timeout: number
	): Promise<SubSourceSubtitle[]> {
		const items: SubSourceSubtitle[] = [];
		for (let page = 1; page <= MAX_PAGES; page++) {
			const params = new URLSearchParams({
				movieId: String(movieId),
				language: languageNames.join(','),
				limit: String(PAGE_SIZE),
				page: String(page)
			});
			const response = await this.apiGet(`/subtitles?${params.toString()}`, timeout);
			const body = await response.json().catch(() => null);
			const data = this.unwrap<SubSourceSubtitle[]>(body, 'subtitle list') ?? [];
			items.push(...data);

			const pages = (body as SubSourceResponse<unknown> | null)?.pagination?.pages ?? 1;
			if (data.length === 0 || page >= pages) break;
		}
		return items;
	}

	private toResult(
		item: SubSourceSubtitle,
		language: LanguageCode,
		releaseName: string | undefined,
		criteria: SubtitleSearchCriteria
	): SubtitleSearchResult {
		const uploader = item.contributors?.find((c) => c.id === item.uploaderId)?.displayname;
		const rating =
			item.rating && item.rating.total > 0 ? item.rating.good - item.rating.bad : undefined;
		return {
			providerId: this.id,
			providerName: this.name,
			providerSubtitleId: String(item.subtitleId),
			language,
			title: criteria.seriesTitle || criteria.title,
			releaseName: releaseName || undefined,
			isForced: isForcedSubtitle(item),
			isHearingImpaired: isHearingImpairedSubtitle(item),
			// SubSource does not say before the download; most are SRT.
			format: 'srt',
			isHashMatch: false,
			matchScore: 0,
			downloadCount: item.downloads,
			rating,
			uploadDate: item.createdAt,
			uploader,
			pageLink: item.link ? `${SITE_URL}${item.link}` : undefined
		};
	}

	/** GET an API path with the key; turns error statuses into typed errors. */
	private async apiGet(
		path: string,
		timeout: number,
		accept = 'application/json'
	): Promise<Response> {
		const response = await this.fetchWithTimeout(`${API_BASE_URL}${path}`, {
			timeout,
			headers: {
				'X-API-Key': this.config.apiKey ?? '',
				'User-Agent': USER_AGENT,
				Accept: accept
			}
		});
		if (response.ok) return response;

		switch (response.status) {
			case 401:
			case 403:
				throw new AuthenticationError('subsource', 'Invalid or missing API key');
			case 404:
				throw new Error(`SubSource: not found (${path.split('?')[0]})`);
			case 429:
				throw new TooManyRequests('subsource', await retryAfterSeconds(response));
			case 500:
			case 502:
			case 503:
			case 504:
				throw new ServiceUnavailable('subsource');
			default:
				throw new Error(`SubSource API request failed: ${response.status}`);
		}
	}

	private async payload<T>(response: Response, what: string): Promise<T | undefined> {
		const body = await response.json().catch(() => null);
		return this.unwrap<T>(body, what);
	}

	/** The `data` of an answer; an answer flagged unsuccessful is an error. */
	private unwrap<T>(body: unknown, what: string): T | undefined {
		if (!body || typeof body !== 'object') {
			throw new ParseResponseError('subsource', `Unreadable ${what} answer`);
		}
		const envelope = body as SubSourceResponse<T>;
		if (envelope.success === false) {
			throw new ParseResponseError(
				'subsource',
				`${what}: ${envelope.message || envelope.error || 'unsuccessful'}`
			);
		}
		return envelope.data;
	}
}

/**
 * Seconds until the limit that refused a request resets. The `X-RateLimit-Reset`
 * header only times the per-minute window; when the hour or day quota is the
 * one used up, the 429 body's `retryAfter` is longer. The longest wins.
 */
export async function retryAfterSeconds(response: Response): Promise<number | undefined> {
	const waits: number[] = [];

	const reset = response.headers.get('x-ratelimit-reset');
	const resetAt = reset ? Date.parse(reset) : NaN;
	if (Number.isFinite(resetAt)) waits.push(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)));

	const retryAfter = Number(response.headers.get('retry-after'));
	if (Number.isFinite(retryAfter) && retryAfter > 0) waits.push(retryAfter);

	try {
		const body = (await response.json()) as { retryAfter?: unknown };
		if (typeof body?.retryAfter === 'number' && body.retryAfter > 0) waits.push(body.retryAfter);
	} catch {
		// No JSON body.
	}

	return waits.length > 0 ? Math.max(...waits) : undefined;
}

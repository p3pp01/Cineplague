/**
 * AnimeTosho Provider Implementation (anime only)
 *
 * AnimeTosho (animetosho.net) indexes anime releases and extracts every
 * subtitle track of their files as a downloadable attachment. Multi-language
 * simulcast releases (Crunchyroll rips such as Erai-raws' "MultiSub") often
 * carry an Italian track. Checked 2026-12-18 on feed.animetosho.net (the old
 * feed.animetosho.org no longer resolves):
 *
 *   /json?show=torrent&btih=<info hash>   one release, by its torrent hash
 *   /json?q=<text>                        releases matching a text search
 *   /json?show=torrent&id=<id>            a release's files and their attachments
 *   attachment URL (storage.animetosho.net/attachments/…xz)   the track, xz-compressed
 *
 * The release behind the library file is found first by the torrent hash
 * recorded at import: its tracks are the file's own, timed exactly. Failing
 * that, releases are searched by the title (romaji and English alternate
 * titles included) and episode, kept when AnimeTosho's TVDB/TMDB ids agree
 * with the library's, and their tracks offered. A file with the very same
 * size as the library's is the same file, so it counts as an exact match.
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
	LanguageCode,
	SubtitleFormat
} from '../../types';
import { createChildLogger } from '#lib/logging/index.js';
import {
	TooManyRequests,
	ServiceUnavailable,
	ParseResponseError
} from '../../errors/ProviderErrors';
import { extractEpisode } from '#lib/server/indexers/parser/patterns/episode.js';
import { canonicalizeLanguageTag } from '#lib/shared/languages.js';
import { languageSatisfies } from '../../requirement-matcher';
import { decompressXz, isXzContent } from '../../archive-xz';
import type {
	AnimeToshoAttachment,
	AnimeToshoEntry,
	AnimeToshoFile,
	AnimeToshoTorrent,
	AnimeToshoTrackInfo
} from './types';
import { readSubtitleResponse } from '../../download-limits.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

export const FEED_URL = 'https://feed.animetosho.net/json';
const SITE_URL = 'https://animetosho.net';
const USER_AGENT = 'Cinephage/1.0';
/**
 * Per-request timeout. The AnimeTosho feed often takes 30-80 s to answer, so
 * the 30 s the search service passes to every provider is raised to this.
 */
export const REQUEST_TIMEOUT_MS = 120_000;

/** Release details read per search: each is one request. */
const MAX_DETAILS = 4;
/** Title variants searched, in order, until one finds releases. */
const MAX_TITLE_QUERIES = 3;
/** A decompressed subtitle track larger than this is refused. */
const MAX_TRACK_BYTES = 20 * 1024 * 1024;

/** Feed listings and release details hardly change within half an hour. */
const CACHE_TTL_MS = 30 * 60 * 1000;
const feedCache = new Map<string, { at: number; entries: AnimeToshoEntry[] }>();
const torrentCache = new Map<string, { at: number; torrent: AnimeToshoTorrent | null }>();

/** Forget cached feed answers (tests). */
export function clearAnimeToshoCache(): void {
	feedCache.clear();
	torrentCache.clear();
}

/** Languages AnimeTosho releases commonly carry (base tags also match their regions). */
export const ANIMETOSHO_LANGUAGES: LanguageCode[] = [
	'en',
	'it',
	'de',
	'fr',
	'es',
	'es-419',
	'pt',
	'pt-BR',
	'ru',
	'ar',
	'id',
	'ms',
	'th',
	'vi',
	'zh',
	'zh-Hans',
	'zh-Hant',
	'ja',
	'ko',
	'pl',
	'tr',
	'nl',
	'sv',
	'fi',
	'no',
	'da',
	'cs',
	'hu',
	'ro',
	'el',
	'he',
	'uk',
	'bg',
	'hr',
	'sr',
	'sk',
	'sl',
	'ca',
	'hi',
	'fa',
	'tl'
];

/** One file of a release whose tracks are offered, and whether it is the library's file. */
export interface FilePick {
	torrent: AnimeToshoTorrent;
	file: AnimeToshoFile;
	exact: boolean;
}

function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

/** Lower-case words of a title, punctuation dropped. */
function words(value: string): string[] {
	return value
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

/** Whether every word of `title` appears in `releaseTitle`. */
export function titleWordsIn(releaseTitle: string, title: string): boolean {
	const wanted = words(title);
	if (wanted.length === 0) return false;
	const have = new Set(words(releaseTitle));
	return wanted.every((word) => have.has(word));
}

/**
 * The canonical language of a track, from its ISO 639-2 code; regional
 * variants are read from the track name (`Brazilian_CR` → pt-BR,
 * `Latin_America_CR` → es-419, `Traditional_CR` → zh-Hant).
 */
export function trackLanguage(info: AnimeToshoTrackInfo | undefined): LanguageCode | null {
	const code = info?.language_code?.trim().toLowerCase();
	if (!code || ['und', 'mul', 'zxx', 'mis'].includes(code)) return null;
	const base = canonicalizeLanguageTag(code);
	if (!base) return null;

	const name = (info?.name ?? '').toLowerCase();
	if (base === 'pt' && /brazil|pt[-_ ]?br/.test(name)) return 'pt-BR';
	if (base === 'es' && /latin|lat[-_ ]?am|419|mexic/.test(name)) return 'es-419';
	if (base === 'zh') {
		if (/trad|hant|\btw\b|\bhk\b/.test(name)) return 'zh-Hant';
		if (/simp|hans|\bcn\b/.test(name)) return 'zh-Hans';
	}
	return base;
}

/** Text subtitle formats only: image tracks (PGS, VobSub) cannot be saved as sidecars. */
export function trackFormat(format: string | null | undefined): SubtitleFormat | null {
	switch ((format ?? '').trim().toUpperCase()) {
		case 'ASS':
			return 'ass';
		case 'SSA':
			return 'ssa';
		case 'SRT':
		case 'SUBRIP':
		case 'UTF8':
		case 'UTF-8':
			return 'srt';
		case 'VTT':
		case 'WEBVTT':
			return 'vtt';
		default:
			return null;
	}
}

/**
 * How a release title relates to the wanted episode: `episode` names it
 * (`S02E05`, `- 05`), `batch` is a pack of the wanted season, null is anything
 * else. A movie search (no episode) takes every release.
 */
export function classifyRelease(
	title: string,
	season: number | undefined,
	episode: number | undefined
): 'episode' | 'batch' | null {
	if (season === undefined || episode === undefined) return 'episode';
	const info = extractEpisode(title)?.info;
	if (!info) return null;

	if (info.episodes?.length) {
		const releaseSeason = info.season ?? season;
		if (releaseSeason !== season) return null;
		if (info.episodes.includes(episode)) return info.episodes.length > 1 ? 'batch' : 'episode';
		return null;
	}
	if (info.absoluteEpisode !== undefined && info.season === undefined) {
		return info.absoluteEpisode === episode ? 'episode' : null;
	}
	if (info.isSeasonPack || info.isCompleteSeries) {
		const seasons = info.seasons ?? (info.season !== undefined ? [info.season] : []);
		return seasons.length === 0 || seasons.includes(season) ? 'batch' : null;
	}
	return null;
}

/**
 * Whether a release is the library's title, by the ids AnimeTosho maps from
 * AniDB: true or false when an id is there to compare, null when none is.
 */
export function releaseMatchesIds(
	torrent: Pick<AnimeToshoTorrent, 'tvdbid' | 'tmdbid' | 'imdbid' | 'tvdb_season'>,
	criteria: Pick<SubtitleSearchCriteria, 'tvdbId' | 'tmdbId' | 'imdbId' | 'season'>
): boolean | null {
	const isEpisode = criteria.season !== undefined;
	if (isEpisode && criteria.tvdbId && torrent.tvdbid) {
		if (torrent.tvdbid !== criteria.tvdbId) return false;
		return torrent.tvdb_season == null || torrent.tvdb_season === criteria.season;
	}
	if (criteria.tmdbId && torrent.tmdbid) {
		return Number(torrent.tmdbid) === criteria.tmdbId;
	}
	if (criteria.imdbId && torrent.imdbid) {
		return torrent.imdbid === criteria.imdbId;
	}
	return null;
}

function hasSubtitleTracks(file: AnimeToshoFile): boolean {
	return (file.attachments ?? []).some((attachment) => attachment.type === 'subtitle');
}

/**
 * The file(s) of a release whose tracks fit the library file: the file of
 * the same size (the very file), else the only file of a release found by its
 * hash, else the episode's file (or, for a movie, the largest file).
 */
export function pickFiles(
	torrent: AnimeToshoTorrent,
	criteria: Pick<SubtitleSearchCriteria, 'fileSize' | 'season' | 'episode'>,
	foundByHash: boolean
): FilePick[] {
	const files = (torrent.files ?? []).filter(hasSubtitleTracks);
	if (files.length === 0) return [];

	if (criteria.fileSize) {
		const same = files.find((file) => file.size === criteria.fileSize);
		if (same) return [{ torrent, file: same, exact: true }];
	}
	if (foundByHash && torrent.files.length === 1) {
		return [{ torrent, file: files[0], exact: true }];
	}

	const isEpisode = criteria.season !== undefined && criteria.episode !== undefined;
	if (!isEpisode) {
		const largest = [...files].sort((a, b) => b.size - a.size)[0];
		return [{ torrent, file: largest, exact: false }];
	}

	if (torrent.files.length === 1) {
		// A single-episode release, already matched by its title.
		return [{ torrent, file: files[0], exact: false }];
	}
	const episodeFile = files.find(
		(file) => classifyRelease(file.filename, criteria.season, criteria.episode) === 'episode'
	);
	return episodeFile ? [{ torrent, file: episodeFile, exact: false }] : [];
}

export class AnimeToshoProvider extends BaseSubtitleProvider {
	protected override _capabilities: ProviderCapabilities = {
		...DEFAULT_CAPABILITIES,
		// The release's own tracks are found by its torrent hash or file size.
		hashVerifiable: true,
		hearingImpairedVerifiable: false,
		// Anime only: series reach it as `anime`, anime movies as movies (canSearch
		// turns non-anime movies away).
		supportsTvShows: false,
		supportsMovies: true,
		supportsAnime: true
	};

	get implementation(): string {
		return 'animetosho';
	}

	get supportedLanguages(): LanguageCode[] {
		return ANIMETOSHO_LANGUAGES;
	}

	get supportsHashSearch(): boolean {
		return false;
	}

	/** Anime only: no request is spent on other titles. */
	canSearch(criteria: SubtitleSearchCriteria): boolean {
		return criteria.isAnime === true && super.canSearch(criteria);
	}

	async search(
		criteria: SubtitleSearchCriteria,
		options?: ProviderSearchOptions
	): Promise<SubtitleSearchResult[]> {
		if (criteria.isAnime !== true) return [];

		try {
			const timeout = Math.max(options?.timeout ?? 0, REQUEST_TIMEOUT_MS);
			const picks: FilePick[] = [];

			if (criteria.infoHash) {
				const torrent = await this.torrent({ btih: criteria.infoHash.toLowerCase() }, timeout);
				if (torrent) picks.push(...pickFiles(torrent, criteria, true));
			}

			if (picks.length === 0) {
				const candidates = await this.findCandidates(criteria, timeout);
				for (const entry of candidates.slice(0, MAX_DETAILS)) {
					const torrent = await this.torrent({ id: String(entry.id) }, timeout);
					if (!torrent) continue;
					const sameTitle = releaseMatchesIds(torrent, criteria);
					if (sameTitle === false) continue;
					if (sameTitle === null && !this.titleMatches(torrent.title, criteria)) continue;

					const found = pickFiles(torrent, criteria, false);
					picks.push(...found);
					if (found.some((pick) => pick.exact)) break;
				}
			}

			const results = this.toResults(picks, criteria);
			const limited = results.slice(0, options?.maxResults || 25);
			this.logSearch(criteria, limited.length);
			return limited;
		} catch (error) {
			this.logError('search', error);
			throw error;
		}
	}

	async download(result: SubtitleSearchResult): Promise<Buffer> {
		try {
			const url = result.providerSubtitleId;
			if (!/^https:\/\/([a-z0-9-]+\.)*animetosho\.net\//i.test(url)) {
				throw new Error('Not an AnimeTosho attachment URL');
			}

			const response = await this.fetchWithTimeout(url, {
				timeout: REQUEST_TIMEOUT_MS,
				headers: { 'User-Agent': USER_AGENT, Accept: '*/*' }
			});
			if (!response.ok) this.throwForStatus(response.status, 'Attachment download');

			const content = await readSubtitleResponse(response);
			return isXzContent(content) ? await decompressXz(content, MAX_TRACK_BYTES) : content;
		} catch (error) {
			this.logError('download', error);
			throw error;
		}
	}

	async test(): Promise<{ success: boolean; message: string; responseTime: number }> {
		const startTime = Date.now();
		try {
			const response = await this.fetchWithTimeout(`${FEED_URL}?q=frieren`, {
				timeout: REQUEST_TIMEOUT_MS,
				headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
			});
			if (!response.ok) this.throwForStatus(response.status, 'Feed');
			const body = await response.json();
			if (!Array.isArray(body)) throw new ParseResponseError('animetosho', 'Feed is not a list');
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

	/** Latin-script names to search by: the library title, then the alternate titles. */
	private searchTitles(criteria: SubtitleSearchCriteria): string[] {
		const latin = /\p{Script=Latin}/u;
		const nonLatinLetter = /(?!\p{Script=Latin})\p{L}/u;
		const titles = [criteria.seriesTitle || criteria.title, ...(criteria.alternateTitles ?? [])];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const title of titles) {
			const trimmed = title?.trim();
			if (!trimmed || !latin.test(trimmed) || nonLatinLetter.test(trimmed)) continue;
			const key = words(trimmed).join(' ');
			if (!key || seen.has(key)) continue;
			seen.add(key);
			out.push(trimmed);
		}
		return out;
	}

	/** Whether a release title carries one of the title's names in full. */
	private titleMatches(releaseTitle: string, criteria: SubtitleSearchCriteria): boolean {
		return this.searchTitles(criteria).some((title) => titleWordsIn(releaseTitle, title));
	}

	/**
	 * Releases worth reading, best first: by the recorded release name when it
	 * looks like one (`[Group] …`), else by each title variant plus the episode
	 * number until a search finds releases of the episode.
	 */
	private async findCandidates(
		criteria: SubtitleSearchCriteria,
		timeout: number
	): Promise<AnimeToshoEntry[]> {
		if (criteria.sceneName?.startsWith('[')) {
			const entries = await this.feed(criteria.sceneName, timeout);
			const wanted = words(criteria.sceneName).join(' ');
			const same = entries.filter((entry) => words(entry.title).join(' ') === wanted);
			if (same.length > 0) return same;
		}

		const isEpisode = criteria.season !== undefined && criteria.episode !== undefined;
		for (const title of this.searchTitles(criteria).slice(0, MAX_TITLE_QUERIES)) {
			const query = isEpisode ? `${title} ${pad2(criteria.episode!)}` : title;
			const entries = await this.feed(query, timeout);
			const ranked = this.rankEntries(entries, criteria);
			if (ranked.length > 0) return ranked;
		}
		return [];
	}

	/**
	 * Keep the releases of the wanted episode (or season pack), best first: the
	 * library file's exact size, then the show most results belong to (the text
	 * search also matches other shows), then multi-subtitle releases when a
	 * language other than English is wanted, single episodes before packs, and
	 * seeders.
	 */
	private rankEntries(
		entries: AnimeToshoEntry[],
		criteria: SubtitleSearchCriteria
	): AnimeToshoEntry[] {
		const kept = entries
			.map((entry) => ({
				entry,
				kind: classifyRelease(entry.title, criteria.season, criteria.episode)
			}))
			.filter(
				(item): item is { entry: AnimeToshoEntry; kind: 'episode' | 'batch' } => item.kind !== null
			);
		if (kept.length === 0) return [];

		const aidCounts = new Map<number, number>();
		for (const { entry } of kept) {
			if (entry.anidb_aid)
				aidCounts.set(entry.anidb_aid, (aidCounts.get(entry.anidb_aid) ?? 0) + 1);
		}
		const mainAid = [...aidCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
		const wantsNonEnglish = criteria.languages.some(
			(language) => !languageSatisfies(language, 'en')
		);

		const score = ({ entry, kind }: (typeof kept)[number]): number => {
			let value = 0;
			if (criteria.fileSize && entry.num_files === 1 && entry.total_size === criteria.fileSize)
				value += 1000;
			if (mainAid && entry.anidb_aid === mainAid) value += 200;
			if (
				wantsNonEnglish &&
				/multi[\s._-]?sub|multi[\s._-]?subs|multiple subtitle/i.test(entry.title)
			)
				value += 100;
			if (kind === 'episode' && entry.num_files === 1) value += 50;
			value += Math.min(entry.seeders ?? 0, 40);
			return value;
		};

		return kept
			.map((item) => ({ entry: item.entry, score: score(item) }))
			.sort((a, b) => b.score - a.score)
			.map((item) => item.entry);
	}

	private toResults(picks: FilePick[], criteria: SubtitleSearchCriteria): SubtitleSearchResult[] {
		const results: SubtitleSearchResult[] = [];
		const seen = new Set<string>();

		for (const { torrent, file, exact } of picks) {
			for (const attachment of file.attachments ?? []) {
				if (attachment.type !== 'subtitle' || seen.has(attachment.url)) continue;
				const language = trackLanguage(attachment.info);
				const format = trackFormat(attachment.info?.format);
				if (!language || !format) continue;
				if (!criteria.languages.some((wanted) => languageSatisfies(language, wanted))) continue;
				seen.add(attachment.url);
				results.push(this.toResult(torrent, file, attachment, language, format, exact));
			}
		}

		// The library file's own tracks first.
		return results.sort((a, b) => Number(b.isHashMatch) - Number(a.isHashMatch));
	}

	private toResult(
		torrent: AnimeToshoTorrent,
		file: AnimeToshoFile,
		attachment: AnimeToshoAttachment,
		language: LanguageCode,
		format: SubtitleFormat,
		exact: boolean
	): SubtitleSearchResult {
		const trackName = attachment.info?.name ?? '';
		const fileStem = file.filename.replace(/\.[a-z0-9]{2,4}$/i, '');
		return {
			providerId: this.id,
			providerName: this.name,
			providerSubtitleId: attachment.url,
			language,
			title: torrent.title,
			// The library's own file needs no release check (its numbering may
			// differ from the release's); another release is named by its file.
			releaseName: exact ? undefined : fileStem,
			fileName: `${fileStem}.${format}`,
			isForced: Boolean(attachment.info?.forced) || /\bsigns?\b|\bsongs?\b|forced/i.test(trackName),
			isHearingImpaired: /\bsdh\b|\bcc\b|hearing/i.test(trackName),
			format,
			isHashMatch: exact,
			matchScore: exact ? 100 : 0,
			downloadUrl: attachment.url,
			downloadCount: torrent.seeders ?? undefined,
			uploader: torrent.title.match(/^\[([^\]]+)\]/)?.[1],
			pageLink: `${SITE_URL}/view/${torrent.id}`
		};
	}

	/** A feed text search, cached. */
	private async feed(query: string, timeout: number): Promise<AnimeToshoEntry[]> {
		const key = query.toLowerCase();
		const cached = feedCache.get(key);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.entries;

		const body = await this.feedGet(new URLSearchParams({ q: query }), timeout);
		if (body !== null && !Array.isArray(body)) {
			throw new ParseResponseError('animetosho', 'Feed search is not a list');
		}
		const entries = (body ?? []) as AnimeToshoEntry[];
		feedCache.set(key, { at: Date.now(), entries });
		return entries;
	}

	/** A release's details by id or info hash, cached; null when AnimeTosho has none. */
	private async torrent(
		by: { id: string } | { btih: string },
		timeout: number
	): Promise<AnimeToshoTorrent | null> {
		const key = 'id' in by ? `id:${by.id}` : `btih:${by.btih}`;
		const cached = torrentCache.get(key);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.torrent;

		const params = new URLSearchParams({ show: 'torrent', ...by });
		const body = (await this.feedGet(params, timeout)) as AnimeToshoTorrent | null;
		const torrent = body && Array.isArray(body.files) ? body : null;
		torrentCache.set(key, { at: Date.now(), torrent });
		if (torrent) {
			logger.debug(
				{ torrentId: torrent.id, title: torrent.title, files: torrent.files.length },
				'[AnimeTosho] Read release'
			);
		}
		return torrent;
	}

	/** GET the JSON feed; a 404 (no such release) is null. */
	private async feedGet(params: URLSearchParams, timeout: number): Promise<unknown> {
		const response = await this.fetchWithTimeout(`${FEED_URL}?${params.toString()}`, {
			timeout,
			headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
		});
		if (response.status === 404) return null;
		if (!response.ok) this.throwForStatus(response.status, 'Feed request');
		try {
			return await response.json();
		} catch {
			throw new ParseResponseError('animetosho', 'Feed answer is not JSON');
		}
	}

	private throwForStatus(status: number, what: string): never {
		if (status === 429) throw new TooManyRequests('animetosho');
		if (status >= 500) throw new ServiceUnavailable('animetosho');
		throw new Error(`${what} failed: HTTP ${status}`);
	}
}

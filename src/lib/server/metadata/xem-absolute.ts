/**
 * Absolute episode numbers from TheXEM, matched onto a library series.
 *
 * Anime releases are numbered across the whole run ("Detective Conan - 1226"),
 * and no metadata source the library uses carries that number. TheXEM maps
 * each TVDB episode (aired order season/episode) to its scene numbering,
 * including the scene absolute number release groups use.
 *
 * The map is keyed by TVDB season/episode, so it only applies to a series whose
 * library numbering IS TVDB aired order: the 'tvdb' ordering, or TMDB's own
 * seasons or a TMDB episode group whose season sizes equal TVDB's (most anime
 * on default TMDB order, "Aired Order (TheTVDB)" groups). TVmaze and IMDb
 * numbering, or TMDB seasons cut differently, would pin numbers on the wrong
 * episodes, so they get none.
 *
 * Where the scene restarts the absolute number with each season (a sequel
 * season that AniDB lists as a show of its own: XEM gives S02E01 scene
 * absolute 1, like S01E01), those numbers are not unique across the series
 * and are skipped (see buildTvdbToSceneAbsolute).
 *
 * This module is pure: parsing and planning only (see xem-absolute-backfill.ts).
 */

import type { EpisodeOrderingSource } from './ordering/types.js';

/** One numbering of an episode in a XEM map entry. */
export interface XemNumbering {
	season: number;
	episode: number;
	absolute: number;
}

/** One TVDB episode and its scene numbering. */
export interface XemMapEntry {
	tvdb: XemNumbering;
	scene: XemNumbering;
}

function readNumbering(value: unknown): XemNumbering | null {
	if (!value || typeof value !== 'object') return null;
	const { season, episode, absolute } = value as Record<string, unknown>;
	if (!Number.isInteger(season) || !Number.isInteger(episode) || !Number.isInteger(absolute)) {
		return null;
	}
	return { season: season as number, episode: episode as number, absolute: absolute as number };
}

/**
 * Entries of a `map/all?origin=tvdb` response. Null when XEM answers that it
 * does not know the show (`result: "failure"`). Entries without a complete
 * tvdb and scene numbering are dropped.
 */
export function parseXemMap(body: unknown): XemMapEntry[] | null {
	if (!body || typeof body !== 'object') return null;
	const { result, data } = body as Record<string, unknown>;
	if (result !== 'success' || !Array.isArray(data)) return null;

	const entries: XemMapEntry[] = [];
	for (const raw of data) {
		if (!raw || typeof raw !== 'object') continue;
		const tvdb = readNumbering((raw as Record<string, unknown>).tvdb);
		const scene = readNumbering((raw as Record<string, unknown>).scene);
		if (tvdb && scene) entries.push({ tvdb, scene });
	}
	return entries;
}

/** Regular-episode count per season (season 0 ignored). */
export function regularSeasonSizes(items: Iterable<{ seasonNumber: number }>): Map<number, number> {
	const sizes = new Map<number, number>();
	for (const item of items) {
		if (item.seasonNumber <= 0) continue;
		sizes.set(item.seasonNumber, (sizes.get(item.seasonNumber) ?? 0) + 1);
	}
	return sizes;
}

/**
 * Whether the library's seasons are TVDB's seasons: every season up to the
 * last one both sides have holds the same number of episodes. The one
 * exception is a latest season both sides share, which may still be airing
 * and so be longer on whichever side updated first. Seasons past the other
 * side's last season (a new season one side already lists) are not compared;
 * their episodes simply find no match.
 */
export function seasonSizesMatchTvdb(
	librarySizes: ReadonlyMap<number, number>,
	tvdbSizes: ReadonlyMap<number, number>
): boolean {
	if (librarySizes.size === 0 || tvdbSizes.size === 0) return false;
	const lastLibrary = Math.max(...librarySizes.keys());
	const lastTvdb = Math.max(...tvdbSizes.keys());
	const lastCommon = Math.min(lastLibrary, lastTvdb);

	for (let season = 1; season <= lastCommon; season++) {
		const library = librarySizes.get(season) ?? 0;
		const tvdb = tvdbSizes.get(season) ?? 0;
		if (library === tvdb) continue;
		if (season === lastLibrary && season === lastTvdb) continue;
		return false;
	}
	return true;
}

export interface LibraryEpisodeNumbering {
	id: string;
	seasonNumber: number;
	episodeNumber: number;
	absoluteEpisodeNumber: number | null;
}

export type XemAbsoluteSkipReason =
	/** The series' numbering is TVmaze's or IMDb's, never TVDB's. */
	| 'ordering'
	/** TMDB seasons or a TMDB group whose seasons are not TVDB's. */
	| 'season-sizes'
	/** XEM listed no usable regular episode. */
	| 'empty-map';

export interface XemAbsoluteUpdate {
	id: string;
	absoluteEpisodeNumber: number | null;
}

export type XemAbsolutePlan =
	| { eligible: false; reason: XemAbsoluteSkipReason }
	| {
			eligible: true;
			/** Rows to write; null clears a stored number XEM gives to another episode. */
			updates: XemAbsoluteUpdate[];
			/** Regular library episodes XEM gave a number. */
			mapped: number;
			/** Regular library episodes XEM has no (unambiguous) number for. */
			unmapped: number;
	  };

function key(season: number, episode: number): string {
	return `${season}x${episode}`;
}

/**
 * TVDB season/episode -> scene absolute number. Specials and non-positive
 * numbers are left out, and so is any number XEM gives to more than one TVDB
 * episode (or any TVDB episode it lists twice with different numbers): a file
 * named by that number could be either episode.
 */
export function buildTvdbToSceneAbsolute(entries: readonly XemMapEntry[]): Map<string, number> {
	const byKey = new Map<string, number>();
	const conflictingKeys = new Set<string>();
	const keysByAbsolute = new Map<number, Set<string>>();

	for (const { tvdb, scene } of entries) {
		if (tvdb.season <= 0 || tvdb.episode <= 0 || scene.absolute <= 0) continue;
		const k = key(tvdb.season, tvdb.episode);
		const previous = byKey.get(k);
		if (previous !== undefined && previous !== scene.absolute) conflictingKeys.add(k);
		byKey.set(k, scene.absolute);
		const keys = keysByAbsolute.get(scene.absolute) ?? new Set<string>();
		keys.add(k);
		keysByAbsolute.set(scene.absolute, keys);
	}

	for (const keys of keysByAbsolute.values()) {
		if (keys.size > 1) for (const k of keys) conflictingKeys.add(k);
	}
	for (const k of conflictingKeys) byKey.delete(k);
	return byKey;
}

/**
 * Whether a series on this ordering can be TVDB aired order: 'tvdb' always is,
 * TMDB order and TMDB groups are when their season sizes equal TVDB's.
 */
export function xemOrderingCandidate(ordering: EpisodeOrderingSource): boolean {
	return ordering === 'tvdb' || ordering === 'tmdb' || ordering === 'tmdb_group';
}

/**
 * Absolute numbers to write for a series, or why it gets none.
 *
 * Every regular episode XEM maps gets the scene absolute number (stored values
 * that disagree are overwritten: XEM is the authority here). An episode XEM
 * does not map keeps its stored number, unless that number now belongs to a
 * mapped episode - two episodes with one number would turn a single file
 * into a double episode on import.
 */
export function planXemAbsoluteNumbers(
	ordering: EpisodeOrderingSource,
	libraryEpisodes: readonly LibraryEpisodeNumbering[],
	entries: readonly XemMapEntry[]
): XemAbsolutePlan {
	if (!xemOrderingCandidate(ordering)) return { eligible: false, reason: 'ordering' };

	const absoluteByKey = buildTvdbToSceneAbsolute(entries);
	if (absoluteByKey.size === 0) return { eligible: false, reason: 'empty-map' };

	if (ordering !== 'tvdb') {
		const tvdbSizes = regularSeasonSizes(
			entries.map((entry) => ({ seasonNumber: entry.tvdb.season }))
		);
		if (!seasonSizesMatchTvdb(regularSeasonSizes(libraryEpisodes), tvdbSizes)) {
			return { eligible: false, reason: 'season-sizes' };
		}
	}

	const updates: XemAbsoluteUpdate[] = [];
	const assigned = new Set<number>();
	const unmappedEpisodes: LibraryEpisodeNumbering[] = [];
	let mapped = 0;

	for (const episode of libraryEpisodes) {
		const absolute =
			episode.seasonNumber > 0
				? absoluteByKey.get(key(episode.seasonNumber, episode.episodeNumber))
				: undefined;
		if (absolute === undefined) {
			unmappedEpisodes.push(episode);
			continue;
		}
		mapped++;
		assigned.add(absolute);
		if (episode.absoluteEpisodeNumber !== absolute) {
			updates.push({ id: episode.id, absoluteEpisodeNumber: absolute });
		}
	}

	for (const episode of unmappedEpisodes) {
		if (episode.absoluteEpisodeNumber !== null && assigned.has(episode.absoluteEpisodeNumber)) {
			updates.push({ id: episode.id, absoluteEpisodeNumber: null });
		}
	}

	return {
		eligible: true,
		updates,
		mapped,
		unmapped: unmappedEpisodes.filter((episode) => episode.seasonNumber > 0).length
	};
}

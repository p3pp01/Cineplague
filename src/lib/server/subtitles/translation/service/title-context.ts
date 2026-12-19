/**
 * Title context for a job (plan § 8.1): what the local database knows about
 * the movie or episode, plus the character names of the TMDB cast.
 *
 * TMDB gives names only. The cast's `gender` is the actor's, which in anime
 * often differs from the character's, so gender comes from the character
 * pass on the dialogue instead.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, movies, series } from '#lib/server/db/schema.js';
import { tmdb } from '#lib/server/tmdb.js';
import type { Credits } from '#lib/types/tmdb.js';
import type { TitleContext } from '../types.js';

const MAX_CAST = 40;

export interface JobTitleContext {
	title: TitleContext;
	originalLanguage: string | null;
	/** Memory scope: the series for episodes, the movie itself for movies. */
	scope: { scopeType: 'series' | 'movie'; scopeId: string };
}

/** Character names from TMDB credits, in billing order, without placeholders. */
export function castCharacters(credits: Credits | undefined | null): string[] {
	if (!credits?.cast) return [];
	const names: string[] = [];
	for (const member of [...credits.cast].sort((a, b) => a.order - b.order)) {
		for (const part of (member.character ?? '').split('/')) {
			const name = part
				.replace(/\(voice\)|\(uncredited\)/gi, '')
				.replace(/\s+/g, ' ')
				.trim();
			if (!name || /^(himself|herself|themselves|narrator|additional voices?)$/i.test(name)) {
				continue;
			}
			if (!names.includes(name)) names.push(name);
		}
		if (names.length >= MAX_CAST) break;
	}
	return names;
}

async function tmdbCast(load: () => Promise<{ credits?: Credits }>): Promise<string[]> {
	try {
		const details = await Promise.race([
			load(),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error('TMDB timeout')), 15_000))
		]);
		return castCharacters(details.credits);
	} catch {
		// The cast is a hint; a translation does not wait for TMDB.
		return [];
	}
}

export async function loadTitleContext(
	owner: { movieId?: string | null; episodeId?: string | null },
	options: { cast?: boolean } = {}
): Promise<JobTitleContext | null> {
	const withCast = options.cast ?? true;
	if (owner.movieId) {
		const movie = db.select().from(movies).where(eq(movies.id, owner.movieId)).get();
		if (!movie) return null;
		const characters =
			withCast && movie.tmdbId ? await tmdbCast(() => tmdb.getMovie(movie.tmdbId!)) : [];
		return {
			title: {
				title: movie.title,
				originalTitle: movie.originalTitle,
				year: movie.year,
				genres: movie.genres ?? [],
				overview: movie.overview,
				characters
			},
			originalLanguage: movie.originalLanguage ?? null,
			scope: { scopeType: 'movie', scopeId: movie.id }
		};
	}
	if (!owner.episodeId) return null;
	const episode = db.select().from(episodes).where(eq(episodes.id, owner.episodeId)).get();
	if (!episode) return null;
	const show = db.select().from(series).where(eq(series.id, episode.seriesId)).get();
	if (!show) return null;
	const characters =
		withCast && show.tmdbId ? await tmdbCast(() => tmdb.getTVShow(show.tmdbId!)) : [];
	return {
		title: {
			title: show.title,
			originalTitle: show.originalTitle,
			year: show.year,
			genres: show.genres ?? [],
			overview: show.overview,
			season: episode.seasonNumber,
			episode: episode.episodeNumber,
			episodeTitle: episode.title,
			episodeOverview: episode.overview,
			characters
		},
		originalLanguage: show.originalLanguage ?? null,
		scope: { scopeType: 'series', scopeId: show.id }
	};
}

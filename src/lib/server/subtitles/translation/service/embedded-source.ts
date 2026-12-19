/**
 * Subtitle tracks inside the video as translation sources (plan § 6).
 *
 * An embedded text track (ASS, SRT, WebVTT) has the video's own timing, so
 * it beats a sidecar whose timing was never checked: a sidecar from another
 * release can drift by seconds after a cut. Image tracks (PGS, VobSub) are
 * left out: they would need OCR first.
 *
 * Tracks are read on demand and kept in a small cache, because a plan reads
 * the source to estimate the cost and the job reads it again to translate.
 */

import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';
import { runFFprobe } from '#lib/server/library/ffprobe.js';
import { decodeToUtf8 } from '../../encoding.js';
import { extractTextTrack, minimumCues } from '../../embedded/extract.js';
import {
	listEmbeddedSubtitleTracks,
	type EmbeddedSubtitleTrack
} from '../../sync/embedded-tracks.js';

const logger = createChildLogger({ module: 'SubtitleTranslation', logDomain: 'subtitles' });

const CACHE_SIZE = 24;

export interface VideoFile {
	path: string;
	movieFileId: string | null;
	/** Subtitle languages the library scan saw in the file, when known. */
	subtitleLanguages: string[] | null;
}

/**
 * A "Signs and Songs" or forced track only carries on-screen text: it is not
 * a source for a full subtitle.
 */
export function isPartialTrack(track: Pick<EmbeddedSubtitleTrack, 'forced' | 'title'>): boolean {
	if (track.forced) return true;
	return /\bsigns?\b|\bsongs?\b|\bforced\b|\bsign\s*&\s*songs?\b/i.test(track.title ?? '');
}

/** Text tracks that can be a translation source, in stream order. */
export function sourceTracks(tracks: EmbeddedSubtitleTrack[]): EmbeddedSubtitleTrack[] {
	return tracks.filter((t) => t.kind === 'text' && !t.commentary && !isPartialTrack(t));
}

async function rootPath(rootFolderId: string | null): Promise<string | null> {
	if (!rootFolderId) return null;
	const root = db.select().from(rootFolders).where(eq(rootFolders.id, rootFolderId)).get();
	// A read-only root is a virtual mount (streamed): reading whole videos there is out.
	if (!root || root.readOnly) return null;
	return root.path;
}

function languagesOf(mediaInfo: unknown): string[] | null {
	const list = (mediaInfo as { subtitleLanguages?: unknown } | null)?.subtitleLanguages;
	return Array.isArray(list) ? list.filter((l): l is string => typeof l === 'string') : null;
}

/** The video file of a movie (single-file movies only) or an episode. */
export async function videoFileFor(owner: {
	movieId?: string | null;
	episodeId?: string | null;
}): Promise<VideoFile | null> {
	if (owner.movieId) {
		const movie = db.select().from(movies).where(eq(movies.id, owner.movieId)).get();
		if (!movie) return null;
		const files = db.select().from(movieFiles).where(eq(movieFiles.movieId, movie.id)).all();
		if (files.length !== 1) return null;
		const root = await rootPath(movie.rootFolderId);
		if (!root) return null;
		return {
			path: join(root, movie.path, files[0].relativePath),
			movieFileId: files[0].id,
			subtitleLanguages: languagesOf(files[0].mediaInfo)
		};
	}
	if (!owner.episodeId) return null;
	const episode = db.select().from(episodes).where(eq(episodes.id, owner.episodeId)).get();
	if (!episode) return null;
	const show = db.select().from(series).where(eq(series.id, episode.seriesId)).get();
	if (!show) return null;
	const file = db
		.select()
		.from(episodeFiles)
		.where(eq(episodeFiles.seriesId, show.id))
		.all()
		.find((f) => (f.episodeIds as string[] | null)?.includes(episode.id));
	if (!file) return null;
	const root = await rootPath(show.rootFolderId);
	if (!root) return null;
	return {
		path: join(root, show.path, file.relativePath),
		movieFileId: null,
		subtitleLanguages: languagesOf(file.mediaInfo)
	};
}

/** The video's subtitle tracks; empty when it has none or cannot be read. */
export async function probeSubtitleTracks(video: VideoFile): Promise<EmbeddedSubtitleTrack[]> {
	if (extname(video.path).toLowerCase() === '.strm') return [];
	// The scan saw no subtitle track at all: skip opening the file.
	if (video.subtitleLanguages && video.subtitleLanguages.length === 0) return [];
	try {
		const probe = await runFFprobe(video.path);
		return probe ? listEmbeddedSubtitleTracks(probe) : [];
	} catch {
		return [];
	}
}

interface CachedTrack {
	text: string;
	format: 'ass' | 'srt';
}

const cache = new Map<string, CachedTrack>();

async function cacheKey(path: string, index: number): Promise<string | null> {
	try {
		const info = await stat(path);
		return `${path}|${info.size}|${info.mtimeMs}|${index}`;
	} catch {
		return null;
	}
}

/**
 * The text of one embedded track, decoded to UTF-8. Null when the file is
 * gone, the track is no longer a text track, or it is too short to be a full
 * subtitle.
 */
export async function readEmbeddedTrack(
	video: VideoFile,
	streamIndex: number
): Promise<(CachedTrack & { track: EmbeddedSubtitleTrack }) | null> {
	const tracks = await probeSubtitleTracks(video);
	const track = tracks.find((t) => t.index === streamIndex && t.kind === 'text');
	if (!track) return null;
	const key = await cacheKey(video.path, streamIndex);
	if (!key) return null;
	const cached = cache.get(key);
	if (cached) {
		cache.delete(key);
		cache.set(key, cached);
		return { ...cached, track };
	}
	try {
		const extraction = await extractTextTrack(video.path, track);
		if (!extraction || extraction.cueCount < minimumCues(false, null)) return null;
		const entry: CachedTrack = {
			text: decodeToUtf8(extraction.content),
			format: extraction.format
		};
		cache.set(key, entry);
		while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
		return { ...entry, track };
	} catch (error) {
		logger.warn(
			{
				path: video.path,
				streamIndex,
				error: error instanceof Error ? error.message : String(error)
			},
			'[SubtitleTranslation] Could not read an embedded subtitle track'
		);
		return null;
	}
}

/** Forget cached tracks (tests). */
export function clearEmbeddedTrackCache(): void {
	cache.clear();
}

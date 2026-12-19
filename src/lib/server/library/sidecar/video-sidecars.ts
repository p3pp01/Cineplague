/**
 * Per-video sidecar files.
 *
 * A sidecar belongs to exactly one video because its name is that video's stem
 * followed by a known suffix:
 *
 * - subtitles: `{stem}[.lang[-Region]][.forced|.hi|.sdh|.cc|.default]...{ext}`
 *   e.g. `Show - S01E01.it.srt`, `Show - S01E01.en.hi.srt`, `Movie.en.forced.ass`,
 *   plus the VobSub/PGS pair members `.idx` and `.sup`;
 * - thumbnails: `{stem}-thumb.{jpg,jpeg,png,webp,tbn}` (the Kodi/Jellyfin
 *   per-episode still written next to the video).
 *
 * The generated `.nfo` is also per-video but has a deterministic path
 * (`nfoPathFor`), so callers handle it separately.
 *
 * Renames and deletes use this one definition, so a sidecar that follows a
 * rename is the same file that a delete removes.
 */

import { readdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

const SUBTITLE_SUFFIX_RE =
	/^(\.[a-z]{2,3}(-[a-z]{2,4})?|\.(forced|cc|sdh|default))*\.(srt|ass|ssa|sub|vtt|idx|sup)$/i;
const THUMB_SUFFIX_RE = /^-thumb\.(jpe?g|png|webp|tbn)$/i;

export type VideoSidecarKind = 'subtitle' | 'thumb';

export interface VideoSidecar {
	/** File name inside the video's directory. */
	name: string;
	/** Absolute path of the sidecar. */
	path: string;
	/** Everything after the video stem, e.g. `.en.hi.srt` or `-thumb.jpg`. */
	suffix: string;
	kind: VideoSidecarKind;
}

/** Stem of a video path: its file name without the extension. */
export function videoStem(videoPath: string): string {
	return basename(videoPath, extname(videoPath));
}

/**
 * Classify `fileName` as a sidecar of the video whose stem is `stem`.
 * Returns null for the video itself, for other videos' sidecars (including
 * prefix look-alikes such as `Pilot 2.en.srt` for `Pilot`) and for anything
 * else that merely starts with the stem.
 */
export function classifyVideoSidecar(
	fileName: string,
	stem: string
): { suffix: string; kind: VideoSidecarKind } | null {
	if (!stem || !fileName.startsWith(stem)) return null;
	const suffix = fileName.slice(stem.length);
	if (SUBTITLE_SUFFIX_RE.test(suffix)) return { suffix, kind: 'subtitle' };
	if (THUMB_SUFFIX_RE.test(suffix)) return { suffix, kind: 'thumb' };
	return null;
}

/**
 * List the sidecars of `videoPath` present in its directory. Throws when the
 * directory cannot be read, so callers can decide whether that is fatal.
 */
export async function listVideoSidecars(videoPath: string): Promise<VideoSidecar[]> {
	const dir = dirname(videoPath);
	const stem = videoStem(videoPath);
	const entries = await readdir(dir);
	const sidecars: VideoSidecar[] = [];
	for (const entry of entries) {
		const name = String(entry);
		const match = classifyVideoSidecar(name, stem);
		if (match) sidecars.push({ name, path: join(dir, name), ...match });
	}
	return sidecars;
}

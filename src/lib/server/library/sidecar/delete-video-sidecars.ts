/**
 * Sidecar cleanup for a deleted video file.
 *
 * When a movie or episode file is deleted, its own sidecars (subtitles, -thumb
 * image, generated .nfo - see video-sidecars.ts) go with it, through the same
 * recycle-or-unlink decision as the video, and the subtitle rows pointing at
 * them are dropped. Left behind, orphaned subtitles can be attached by the
 * subtitle scanner (SxxExx marker, directory proximity) to the next file
 * imported for the same item - timed for a release that no longer exists.
 */

import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import { eq, inArray } from 'drizzle-orm';
import { basename, dirname } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { deletePhysicalFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { resolveStoredSubtitlePaths } from '#lib/server/subtitles/subtitle-paths.js';
import { nfoPathFor } from './NfoGenerator.js';
import { classifyVideoSidecar, listVideoSidecars, videoStem } from './video-sidecars.js';

const logger = createChildLogger({ module: 'VideoSidecarCleanup', logDomain: 'scans' });

/** Whose subtitle rows to look at: a movie, or the episodes a file covers. */
export type SidecarSubtitleOwner = { movieId: string } | { episodeIds: string[] };

/**
 * Ids of the owner's subtitle rows whose file is a sidecar of the video at
 * `videoPath` (same directory, video stem plus a subtitle suffix). Matched by
 * name, so a row is found even when its file is already gone from disk.
 *
 * Call it BEFORE deleting the video's file row: episode rows resolve against
 * the directory of their episode file. Never throws; returns [] on error.
 */
export async function findSidecarSubtitleRowIds(
	videoPath: string,
	owner: SidecarSubtitleOwner
): Promise<string[]> {
	try {
		let rows: Array<typeof subtitles.$inferSelect>;
		if ('movieId' in owner) {
			rows = await db.select().from(subtitles).where(eq(subtitles.movieId, owner.movieId));
		} else {
			if (owner.episodeIds.length === 0) return [];
			rows = await db
				.select()
				.from(subtitles)
				.where(inArray(subtitles.episodeId, owner.episodeIds));
		}
		if (rows.length === 0) return [];

		const resolved = await resolveStoredSubtitlePaths(rows);
		const dir = dirname(videoPath);
		const stem = videoStem(videoPath);
		return rows
			.filter((row) => {
				const abs = resolved.get(row.id);
				return (
					!!abs &&
					dirname(abs) === dir &&
					classifyVideoSidecar(basename(abs), stem)?.kind === 'subtitle'
				);
			})
			.map((row) => row.id);
	} catch (error) {
		logger.warn(
			{ videoPath, err: error },
			'Could not resolve the subtitle rows of the deleted video file'
		);
		return [];
	}
}

/**
 * Delete - or move to the recycle bin when it is enabled, exactly like the
 * video - the sidecars and generated .nfo of the video at `videoPath`.
 * Best-effort: every failure is logged and skipped. Returns the paths handled.
 */
export async function removeVideoSidecars(
	videoPath: string,
	options: { recycleEnabled: boolean; rootFolderPath: string }
): Promise<string[]> {
	let paths: string[];
	try {
		paths = (await listVideoSidecars(videoPath)).map((sidecar) => sidecar.path);
	} catch {
		// Directory gone or unreadable - nothing left to clean.
		return [];
	}
	paths.push(nfoPathFor(videoPath));

	const handled: string[] = [];
	for (const path of paths) {
		try {
			await deletePhysicalFile(path, options.recycleEnabled, options.rootFolderPath);
			handled.push(path);
		} catch (error) {
			logger.warn({ path, err: error }, 'Could not remove video file sidecar');
		}
	}
	if (handled.length > 0) {
		logger.debug(
			{ videoPath, handled, recycleEnabled: options.recycleEnabled },
			'Removed video file sidecars (recycled if enabled)'
		);
	}
	return handled;
}

/** Drop subtitle rows by id (no-op for an empty list). */
export async function deleteSubtitleRows(ids: string[]): Promise<void> {
	if (ids.length === 0) return;
	await db.delete(subtitles).where(inArray(subtitles.id, ids));
}

export interface DeletedVideoSidecarCleanup {
	/** Absolute path of the video file being deleted. */
	videoPath: string;
	owner: SidecarSubtitleOwner;
	recycleEnabled: boolean;
	rootFolderPath: string;
	/**
	 * Absolute paths of the same item's video files that stay (for an upgrade,
	 * the newly imported file). Sidecars are matched by name, so when one of
	 * them has the same stem in the same directory - `Ep.mkv` replaced by
	 * `Ep.mp4` - the sidecars may already be the remaining file's (its fresh
	 * .nfo, subtitles imported with the release) and are all left alone.
	 */
	remainingVideoPaths: string[];
}

/**
 * Sidecar cleanup for one deleted video: remove (or recycle) its subtitles,
 * -thumb image and .nfo, and drop the subtitle rows pointing at them.
 *
 * Call it after the video itself was deleted and BEFORE its file row is: episode
 * subtitle rows resolve against the directory of their episode file. Never
 * throws. Returns what was done, `skipped` when a remaining file shares the stem.
 */
export async function removeDeletedVideoSidecars(
	options: DeletedVideoSidecarCleanup
): Promise<{ skipped: boolean; files: string[]; subtitleRows: number }> {
	const { videoPath } = options;
	const dir = dirname(videoPath);
	const stem = videoStem(videoPath);
	const shared = options.remainingVideoPaths.some(
		(other) => other !== videoPath && dirname(other) === dir && videoStem(other) === stem
	);
	if (shared) {
		logger.info(
			{ videoPath },
			'Kept sidecars of the deleted video: a remaining file has the same name'
		);
		return { skipped: true, files: [], subtitleRows: 0 };
	}

	const rowIds = await findSidecarSubtitleRowIds(videoPath, options.owner);
	const files = await removeVideoSidecars(videoPath, {
		recycleEnabled: options.recycleEnabled,
		rootFolderPath: options.rootFolderPath
	});
	try {
		await deleteSubtitleRows(rowIds);
	} catch (error) {
		logger.warn({ videoPath, err: error }, 'Could not drop the subtitle rows of the deleted video');
		return { skipped: false, files, subtitleRows: 0 };
	}
	return { skipped: false, files, subtitleRows: rowIds.length };
}

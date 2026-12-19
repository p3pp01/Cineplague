import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { episodes, episodeFiles, series, rootFolders, subtitles } from '#lib/server/db/schema.js';
import { eq, inArray } from 'drizzle-orm';
import { unlink, rmdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import {
	classifyVideoSidecar,
	listVideoSidecars,
	videoStem
} from '#lib/server/library/sidecar/video-sidecars.js';
import { nfoPathFor } from '#lib/server/library/sidecar/NfoGenerator.js';
import { resolveStoredSubtitlePaths } from '#lib/server/subtitles/subtitle-paths.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LibraryEpisodeFilesApi', logDomain: 'scans' });

/**
 * DELETE /api/library/episodes/[id]/files/[fileId]
 * Delete a specific file associated with an episode
 */
export const DELETE: RequestHandler = async ({ params }) => {
	try {
		const { id: episodeId, fileId } = params;

		// Get the episode to verify it exists
		const [episode] = await db
			.select({ id: episodes.id, seriesId: episodes.seriesId })
			.from(episodes)
			.where(eq(episodes.id, episodeId));

		if (!episode) {
			return Response.json({ success: false, error: 'Episode not found' }, { status: 404 });
		}

		// Get file with series and root folder info
		const [file] = await db
			.select({
				id: episodeFiles.id,
				relativePath: episodeFiles.relativePath,
				seriesId: episodeFiles.seriesId,
				episodeIds: episodeFiles.episodeIds,
				seriesPath: series.path,
				rootFolderPath: rootFolders.path,
				rootFolderReadOnly: rootFolders.readOnly
			})
			.from(episodeFiles)
			.innerJoin(series, eq(episodeFiles.seriesId, series.id))
			.leftJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
			.where(eq(episodeFiles.id, fileId));

		if (!file) {
			return Response.json({ success: false, error: 'File not found' }, { status: 404 });
		}

		// Verify this file is associated with the episode
		const fileEpisodeIds = file.episodeIds || [];
		if (!fileEpisodeIds.includes(episodeId)) {
			return Response.json(
				{ success: false, error: 'File is not associated with this episode' },
				{ status: 400 }
			);
		}

		// Block deletion from read-only folders
		if (file.rootFolderReadOnly) {
			return Response.json(
				{ success: false, error: 'Cannot delete files from read-only folder' },
				{ status: 400 }
			);
		}

		// Subtitle rows that point at this video's own sidecars. Resolved while
		// the episode file row still exists, since episode rows resolve against
		// the directory of their episode file.
		let sidecarSubtitleIds: string[] = [];

		// Delete file from disk
		if (file.rootFolderPath && file.seriesPath && file.relativePath) {
			const fullPath = join(file.rootFolderPath, file.seriesPath, file.relativePath);
			sidecarSubtitleIds = await findSidecarSubtitleRowIds(fullPath, fileEpisodeIds);
			try {
				await unlink(fullPath);
				logger.debug({ fullPath }, '[API] Deleted episode file');
			} catch {
				logger.warn({ fullPath }, '[API] Could not delete episode file from disk');
			}

			// Remove the video's own sidecars (subtitles, -thumb, .nfo). Left
			// behind they are orphans that the subtitle scanner can later attach,
			// by their SxxExx marker, to the next file imported for the episode -
			// a subtitle timed for a release that no longer exists.
			await removeVideoSidecars(fullPath);

			// Try to remove empty parent directories up to series folder
			const seriesFolder = join(file.rootFolderPath, file.seriesPath);
			let currentDir = dirname(fullPath);
			while (currentDir !== seriesFolder && currentDir.startsWith(seriesFolder)) {
				try {
					await rmdir(currentDir);
					logger.debug({ dir: currentDir }, '[API] Removed empty directory');
					currentDir = dirname(currentDir);
				} catch {
					// Directory not empty or doesn't exist
					break;
				}
			}
		}

		// Delete file record from database
		await db.delete(episodeFiles).where(eq(episodeFiles.id, fileId));
		if (sidecarSubtitleIds.length > 0) {
			await db.delete(subtitles).where(inArray(subtitles.id, sidecarSubtitleIds));
		}

		// Update hasFile for all episodes that were covered by this file
		if (fileEpisodeIds.length > 0) {
			// Get all remaining files for this series
			const remainingFiles = await db
				.select({ episodeIds: episodeFiles.episodeIds })
				.from(episodeFiles)
				.where(eq(episodeFiles.seriesId, file.seriesId));

			// For each episode, check if it still has any files
			for (const epId of fileEpisodeIds) {
				const stillHasFile = remainingFiles.some(
					(f) => f.episodeIds && f.episodeIds.includes(epId)
				);

				if (!stillHasFile) {
					await db
						.update(episodes)
						.set({ hasFile: false, lastSearchTime: null })
						.where(eq(episodes.id, epId));
				}
			}
		}

		libraryMediaEvents.emitLibraryDataChanged({
			source: 'episode',
			reason: 'episode-file-deleted',
			entityId: file.seriesId
		});

		return Response.json({ success: true });
	} catch (error) {
		logger.error('[API] Error deleting episode file', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to delete file'
			},
			{ status: 500 }
		);
	}
};

/**
 * Ids of the subtitle rows of `episodeIds` whose file is a sidecar of the
 * video at `videoPath` (same directory, video stem plus a subtitle suffix).
 * Matched by name, so a row is dropped even if its file is already gone.
 */
async function findSidecarSubtitleRowIds(
	videoPath: string,
	episodeIds: string[]
): Promise<string[]> {
	if (episodeIds.length === 0) return [];
	try {
		const rows = await db.select().from(subtitles).where(inArray(subtitles.episodeId, episodeIds));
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
			'[API] Could not resolve subtitle rows of the deleted episode file'
		);
		return [];
	}
}

/** Best-effort removal of the video's sidecars and generated .nfo. */
async function removeVideoSidecars(videoPath: string): Promise<void> {
	let paths: string[];
	try {
		paths = (await listVideoSidecars(videoPath)).map((sidecar) => sidecar.path);
	} catch {
		// Directory gone or unreadable - nothing left to clean.
		return;
	}
	paths.push(nfoPathFor(videoPath));
	for (const path of paths) {
		try {
			await unlink(path);
			logger.debug({ path }, '[API] Deleted episode file sidecar');
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
			logger.warn({ path, err: error }, '[API] Could not delete episode file sidecar');
		}
	}
}

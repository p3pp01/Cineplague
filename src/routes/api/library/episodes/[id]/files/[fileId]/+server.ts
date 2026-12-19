import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { episodes, episodeFiles, series, rootFolders } from '#lib/server/db/schema.js';
import { and, eq, ne } from 'drizzle-orm';
import { rmdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { deletePhysicalFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { removeDeletedVideoSidecars } from '#lib/server/library/sidecar/delete-video-sidecars.js';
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

		// Delete file from disk
		if (file.rootFolderPath && file.seriesPath && file.relativePath) {
			const fullPath = join(file.rootFolderPath, file.seriesPath, file.relativePath);
			let recycleEnabled = false;
			try {
				({ recycleEnabled } = await getFileManagementSettings());
				await deletePhysicalFile(fullPath, recycleEnabled, file.rootFolderPath);
				logger.debug(
					{ fullPath, recycleEnabled },
					'[API] Removed episode file (recycled if enabled)'
				);
			} catch {
				logger.warn({ fullPath }, '[API] Could not delete episode file from disk');
			}

			// Remove (or recycle) the video's own sidecars - subtitles, -thumb,
			// .nfo - and their subtitle rows, while the file row still exists
			// (episode subtitle rows resolve against their episode file).
			const seriesDir = join(file.rootFolderPath, file.seriesPath);
			const otherFiles = await db
				.select({ relativePath: episodeFiles.relativePath })
				.from(episodeFiles)
				.where(and(eq(episodeFiles.seriesId, file.seriesId), ne(episodeFiles.id, fileId)));
			await removeDeletedVideoSidecars({
				videoPath: fullPath,
				owner: { episodeIds: fileEpisodeIds },
				recycleEnabled,
				rootFolderPath: file.rootFolderPath,
				remainingVideoPaths: otherFiles.map((other) => join(seriesDir, other.relativePath))
			});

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

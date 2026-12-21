/**
 * End-to-end coverage for the import-time upgrade gate
 * (import-upgrade-gate.ts) inside ImportService: a download enrolled from
 * the Unmatched tab, or a grab a newer file overtook, must be judged against
 * the files it meets - rejected when it is not an upgrade, replacing them
 * when it is - instead of landing beside them.
 *
 * Modelled on the Chunibyo S2 case (2026-12-20): an iAHD x265 season pack
 * left in the client after failed imports was enrolled and imported next to
 * the BD Remux already in the library, because one unmatched extra file in
 * the pack (E13) kept the old files from being retired. Nothing compared the
 * pack with the Remux either (under Balanced it does beat it, 500 to 440, so
 * the right outcome there was a replacement, not a duplicate).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, access, truncate, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadQueue,
	movies,
	movieFiles,
	rootFolders,
	series,
	seasons,
	episodes,
	episodeFiles
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const markImported = vi.fn();
const markFailed = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImported: (...args: unknown[]) => markImported(...args),
		markFailed: (...args: unknown[]) => markFailed(...args)
	}
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/media-info.js')>();
	return {
		...actual,
		mediaInfoService: { extractMediaInfo: (...args: unknown[]) => extractMediaInfo(...args) }
	};
});

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { qualityFilter } = await import('#lib/server/quality/index.js');

const MOVIE_ROOT_ID = 'rf-ug-movie';
const TV_ROOT_ID = 'rf-ug-tv';
const DOWNLOAD_CLIENT_ID = 'dc-ug';

const IAHD_PACK =
	'Love,.Chunibyo.&.Other.Delusions!.S02.1080p.Blu-Ray.10-Bit.Dual-Audio.DTS-HD.x265-iAHD';
const IAHD_HASH = '6d143e549d11f97be6194495a6fcf8192d5d975c';

const BEFORE_GRAB = '2026-12-10T00:00:00.000Z';
const GRAB = '2026-12-16T03:36:41.018Z';
const AFTER_GRAB = '2026-12-20T00:15:36.701Z';

type ImportJob = {
	success: boolean;
	importedFiles: Array<{ transferMode?: string }>;
	failedFiles: Array<{ error?: string; notAnUpgrade?: boolean }>;
};

describe('ImportService import-time upgrade gate', () => {
	let movieRootDir: string;
	let tvRootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		markImported.mockReset();
		markFailed.mockReset();
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'hevc', width: 1920, height: 1080 });
		movieRootDir = await mkdtemp(join(tmpdir(), 'cinephage-ug-movie-'));
		tvRootDir = await mkdtemp(join(tmpdir(), 'cinephage-ug-tv-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-ug-dl-'));
		await testDb.db.insert(rootFolders).values([
			{ id: MOVIE_ROOT_ID, name: 'Movies', path: movieRootDir, mediaType: 'movie' },
			{ id: TV_ROOT_ID, name: 'TV', path: tvRootDir, mediaType: 'tv' }
		]);
		await testDb.db.insert(downloadClients).values({
			id: DOWNLOAD_CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		qualityFilter.clearCache();
		await qualityFilter.seedDefaultScoringProfiles();
		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		qualityFilter.clearCache();
		await rm(movieRootDir, { recursive: true, force: true });
		await rm(tvRootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	async function writeVideo(path: string) {
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, 60 * 1024 * 1024);
	}

	/**
	 * Season 2 with E01-E02 in the library (episode 13 does not exist), each
	 * owned by one existing file, and a download holding an iAHD-style pack
	 * of E01, E02 and an unmatched E13.
	 */
	async function seedSeasonPack(existing: {
		sceneName: string;
		quality: { resolution: string; source: string; codec: string };
		releaseGroup: string;
		dateAdded: string;
	}) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 45501,
			title: 'Love, Chunibyo & Other Delusions!',
			year: 2012,
			path: 'Love, Chunibyo & Other Delusions! (2012)',
			rootFolderId: TV_ROOT_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 2 });

		const existingFileIds: string[] = [];
		for (const episodeNumber of [1, 2]) {
			const [ep] = await testDb.db
				.insert(episodes)
				.values({
					seriesId,
					seasonNumber: 2,
					episodeNumber,
					title: `Episode ${episodeNumber}`,
					monitored: true,
					hasFile: true
				})
				.returning();
			const id = randomUUID();
			existingFileIds.push(id);
			await testDb.db.insert(episodeFiles).values({
				id,
				seriesId,
				seasonNumber: 2,
				episodeIds: [ep.id],
				relativePath: `Season 02/Existing - S02E0${episodeNumber}.mkv`,
				sceneName: existing.sceneName,
				quality: existing.quality,
				releaseGroup: existing.releaseGroup,
				size: 3 * 1024 * 1024 * 1024,
				dateAdded: existing.dateAdded,
				infoHash: 'existing-release-hash'
			});
		}

		const packDir = join(downloadDir, IAHD_PACK);
		await mkdir(packDir);
		for (const episodeNumber of [1, 2, 13]) {
			await writeVideo(
				join(
					packDir,
					`Love,.Chunibyo.&.Other.Delusions!.S02E${String(episodeNumber).padStart(2, '0')}.1080p.Blu-Ray.10-Bit.Dual-Audio.DTS-HD.x265-iAHD.mkv`
				)
			);
		}

		return { seriesId, existingFileIds, packDir };
	}

	async function insertQueueRow(values: Partial<typeof downloadQueue.$inferInsert>) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: DOWNLOAD_CLIENT_ID,
			downloadId: IAHD_HASH,
			infoHash: IAHD_HASH,
			title: IAHD_PACK,
			protocol: 'torrent',
			status: 'seeding',
			...values
		});
		const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
		return row;
	}

	async function runImportSeries(queueItem: typeof downloadQueue.$inferSelect): Promise<ImportJob> {
		const worker = new ImportWorker({
			queueItemId: queueItem.id,
			mediaType: 'episode',
			title: 'Love, Chunibyo & Other Delusions!'
		});
		return (
			service as unknown as {
				importSeries: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<ImportJob>;
			}
		).importSeries(queueItem, worker, {}, false);
	}

	async function seriesFiles(seriesId: string) {
		return testDb.db.select().from(episodeFiles).where(eq(episodeFiles.seriesId, seriesId));
	}

	// Better than the 1080p pack under any profile: a resolution downgrade.
	const UHD = {
		sceneName:
			'Love.Chunibyo.and.Other.Delusions.S02.2160p.UHD.BluRay.x265.10bit.HDR.DTS-HD.MA.5.1-GRP',
		quality: { resolution: '2160p', source: 'bluray', codec: 'h265' },
		releaseGroup: 'GRP'
	};
	const WEB_720 = {
		sceneName: 'Love.Chunibyo.and.Other.Delusions.S02.720p.WEB-DL.AAC2.0.H.264-SubsPlease',
		quality: { resolution: '720p', source: 'webdl', codec: 'h264' },
		releaseGroup: 'SubsPlease'
	};

	it('rejects an enrolled season pack that is not an upgrade, leaving the library untouched', async () => {
		const { seriesId, existingFileIds, packDir } = await seedSeasonPack({
			...UHD,
			dateAdded: AFTER_GRAB
		});
		const queueItem = await insertQueueRow({
			seriesId,
			seasonNumber: 2,
			origin: 'unmatched_enroll',
			addedAt: '2026-12-20T00:19:37.716Z',
			outputPath: packDir
		});

		const result = await runImportSeries(queueItem);

		expect(result.success).toBe(false);
		expect(result.importedFiles).toHaveLength(0);
		expect(result.failedFiles.filter((f) => f.notAnUpgrade)).toHaveLength(2);

		const files = await seriesFiles(seriesId);
		expect(files.map((f) => f.id).sort()).toEqual([...existingFileIds].sort());

		expect(markImported).not.toHaveBeenCalled();
		expect(markFailed).toHaveBeenCalledTimes(1);
		const [failedId, message, options] = markFailed.mock.calls[0]!;
		expect(failedId).toBe(queueItem.id);
		expect(message).toContain('not an upgrade');
		expect(options).toEqual({ terminalImport: true });

		// Nothing reached the library folder.
		await expect(
			access(join(tvRootDir, 'Love, Chunibyo & Other Delusions! (2012)', 'Season 02'))
		).rejects.toThrow();
	});

	it('imports an enrolled pack that is an upgrade and retires the old files despite an unmatched extra', async () => {
		const { seriesId, existingFileIds, packDir } = await seedSeasonPack({
			...WEB_720,
			dateAdded: AFTER_GRAB
		});
		const queueItem = await insertQueueRow({
			seriesId,
			seasonNumber: 2,
			origin: 'unmatched_enroll',
			addedAt: '2026-12-20T00:19:37.716Z',
			outputPath: packDir
		});

		const result = await runImportSeries(queueItem);

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		// E13 matches nothing in the library: a failure that must not keep
		// the replaced 720p files beside the new ones.
		expect(result.failedFiles).toHaveLength(1);
		expect(result.failedFiles[0]?.notAnUpgrade).toBeUndefined();

		const files = await seriesFiles(seriesId);
		expect(files).toHaveLength(2);
		expect(files.some((f) => existingFileIds.includes(f.id))).toBe(false);
		expect(files.every((f) => f.infoHash === IAHD_HASH)).toBe(true);
		expect(markImported).toHaveBeenCalledTimes(1);
	});

	it('rejects a grab that a better file overtook after it was grabbed (stale decision)', async () => {
		const { seriesId, existingFileIds, packDir } = await seedSeasonPack({
			...UHD,
			dateAdded: AFTER_GRAB
		});
		const queueItem = await insertQueueRow({
			seriesId,
			seasonNumber: 2,
			indexerName: 'kickasstorrents.to',
			isAutomatic: true,
			addedAt: GRAB,
			outputPath: packDir
		});

		const result = await runImportSeries(queueItem);

		expect(result.success).toBe(false);
		expect(result.failedFiles.filter((f) => f.notAnUpgrade)).toHaveLength(2);
		const files = await seriesFiles(seriesId);
		expect(files.map((f) => f.id).sort()).toEqual([...existingFileIds].sort());
		expect(markFailed.mock.calls[0]?.[2]).toEqual({ terminalImport: true });
	});

	it('trusts the grab decision when the existing files predate the grab', async () => {
		const { seriesId, existingFileIds, packDir } = await seedSeasonPack({
			...UHD,
			dateAdded: BEFORE_GRAB
		});
		const queueItem = await insertQueueRow({
			seriesId,
			seasonNumber: 2,
			indexerName: 'kickasstorrents.to',
			isAutomatic: true,
			isUpgrade: true,
			addedAt: GRAB,
			outputPath: packDir
		});

		const result = await runImportSeries(queueItem);

		// Same behaviour as before the gate: the grab was judged against
		// these very files, so the import replaces them.
		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		const files = await seriesFiles(seriesId);
		expect(files).toHaveLength(2);
		expect(files.some((f) => existingFileIds.includes(f.id))).toBe(false);
	});

	it('rejects an enrolled movie that is not an upgrade over the file in place', async () => {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 4242,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId: MOVIE_ROOT_ID,
			hasFile: true
		});
		const existingId = randomUUID();
		await testDb.db.insert(movieFiles).values({
			id: existingId,
			movieId,
			relativePath: 'Test Movie (2026) [Remux-1080p].mkv',
			sceneName: 'Test.Movie.2026.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-FraMeSToR',
			quality: { resolution: '1080p', source: 'remux', codec: 'h264' },
			releaseGroup: 'FraMeSToR',
			size: 30 * 1024 * 1024 * 1024,
			dateAdded: AFTER_GRAB,
			infoHash: 'remux-movie-hash'
		});

		const sourcePath = join(downloadDir, 'Test.Movie.2026.720p.WEB-DL.AAC2.0.H.264-GRP.mkv');
		await writeVideo(sourcePath);
		extractMediaInfo.mockResolvedValue({ videoCodec: 'h264', width: 1280, height: 720 });

		const queueRow = await insertQueueRow({
			movieId,
			downloadId: 'movie-hash',
			infoHash: 'movie-hash',
			title: 'Test.Movie.2026.720p.WEB-DL.AAC2.0.H.264-GRP',
			origin: 'unmatched_enroll',
			addedAt: '2026-12-20T00:19:37.716Z',
			outputPath: downloadDir
		});

		const worker = new ImportWorker({
			queueItemId: queueRow.id,
			mediaType: 'movie',
			title: 'Test Movie'
		});
		const result = await (
			service as unknown as {
				importMovie: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<ImportJob & { error?: string }>;
			}
		).importMovie(queueRow, worker, {}, false);

		expect(result.success).toBe(false);
		expect(result.failedFiles[0]?.notAnUpgrade).toBe(true);
		const files = await testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
		expect(files.map((f) => f.id)).toEqual([existingId]);
		expect(markImported).not.toHaveBeenCalled();
		expect(markFailed.mock.calls[0]?.[2]).toEqual({ terminalImport: true });
		await expect(access(sourcePath)).resolves.toBeUndefined();
	});
});

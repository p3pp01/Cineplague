/**
 * deleteMovieFile/deleteEpisodeFile should also remove the .nfo sidecar,
 * not just the video file - otherwise retiring a file during an upgrade
 * (or a manual delete) leaves a stale .nfo behind under the old name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, access, readdir } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	movies,
	movieFiles,
	series,
	seasons,
	episodes,
	episodeFiles,
	rootFolders,
	subtitles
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

const { ImportService } = await import('./ImportService');

describe('ImportService.deleteMovieFile / deleteEpisodeFile remove the .nfo sidecar too', () => {
	let rootDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-delete-nfo-'));
		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	it('deletes the movie .nfo alongside the video file', async () => {
		const rootFolderId = randomUUID();
		await testDb.db.insert(rootFolders).values({
			id: rootFolderId,
			name: 'Movies',
			path: rootDir,
			mediaType: 'movie'
		});
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 1,
			title: 'Test Movie',
			path: 'Test Movie (2024)',
			rootFolderId,
			hasFile: true
		});
		const fileId = randomUUID();
		const relativePath = 'Test Movie (2024) [1080p].mkv';
		await testDb.db.insert(movieFiles).values({ id: fileId, movieId, relativePath });

		const movieDir = join(rootDir, 'Test Movie (2024)');
		mkdirSync(movieDir, { recursive: true });
		const videoPath = join(movieDir, relativePath);
		const nfoPath = join(movieDir, 'Test Movie (2024) [1080p].nfo');
		writeFileSync(videoPath, 'video bytes');
		writeFileSync(nfoPath, '<movie></movie>');

		const result = await service.deleteMovieFile(fileId, movieId, false);

		expect(result.success).toBe(true);
		await expect(access(videoPath)).rejects.toThrow();
		await expect(access(nfoPath)).rejects.toThrow();
	});

	it('deletes the episode .nfo alongside the video file', async () => {
		const rootFolderId = randomUUID();
		await testDb.db.insert(rootFolders).values({
			id: rootFolderId,
			name: 'TV',
			path: rootDir,
			mediaType: 'tv'
		});
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 2,
			title: 'Test Show',
			path: 'Test Show (2024)',
			rootFolderId
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [ep] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 1, episodeNumber: 1, hasFile: true })
			.returning();
		const fileId = randomUUID();
		const relativePath = 'Season 01/Test Show - S01E01 - Pilot [1080p].mkv';
		await testDb.db.insert(episodeFiles).values({
			id: fileId,
			seriesId,
			seasonNumber: 1,
			episodeIds: [ep.id],
			relativePath
		});

		const seasonDir = join(rootDir, 'Test Show (2024)', 'Season 01');
		mkdirSync(seasonDir, { recursive: true });
		const videoPath = join(rootDir, 'Test Show (2024)', relativePath);
		const nfoPath = join(
			rootDir,
			'Test Show (2024)',
			'Season 01/Test Show - S01E01 - Pilot [1080p].nfo'
		);
		writeFileSync(videoPath, 'video bytes');
		writeFileSync(nfoPath, '<episodedetails></episodedetails>');

		const result = await service.deleteEpisodeFile(fileId, seriesId, false);

		expect(result.success).toBe(true);
		await expect(access(videoPath)).rejects.toThrow();
		await expect(access(nfoPath)).rejects.toThrow();
	});
});

describe("upgrade retirement takes the old file's subtitles along", () => {
	let rootDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-upgrade-subs-'));
		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	async function seedMovie(files: string[]) {
		const rootFolderId = randomUUID();
		await testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'Movies', path: rootDir, mediaType: 'movie' });
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 11,
			title: 'Movie',
			path: 'Movie (2020)',
			rootFolderId,
			hasFile: true
		});
		const dir = join(rootDir, 'Movie (2020)');
		mkdirSync(dir, { recursive: true });
		for (const name of files) writeFileSync(join(dir, name), 'x');
		return { movieId, dir };
	}

	async function seedEpisode(files: string[]) {
		const rootFolderId = randomUUID();
		await testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'TV', path: rootDir, mediaType: 'tv' });
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 12,
			title: 'Show',
			path: 'Show (2018)',
			rootFolderId
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [ep] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 1, episodeNumber: 1, hasFile: true })
			.returning();
		const dir = join(rootDir, 'Show (2018)', 'Season 01');
		mkdirSync(dir, { recursive: true });
		for (const name of files) writeFileSync(join(dir, name), 'x');
		return { seriesId, episodeId: ep.id, dir };
	}

	const subtitleIds = async () =>
		(await testDb.db.select({ id: subtitles.id }).from(subtitles)).map((row) => row.id).sort();

	it("movie upgrade: removes the old release's subtitles, -thumb and rows, keeps the new file's", async () => {
		const OLD = 'Movie (2020) [WEBDL-720p]';
		const NEW = 'Movie (2020) [Bluray-1080p]';
		const { movieId, dir } = await seedMovie([
			`${OLD}.mkv`,
			`${OLD}.nfo`,
			`${OLD}.it.srt`,
			`${OLD}.en.hi.srt`,
			`${OLD}-thumb.jpg`,
			`${NEW}.mkv`,
			`${NEW}.nfo`,
			`${NEW}.it.srt`
		]);
		const oldId = randomUUID();
		const newId = randomUUID();
		await testDb.db.insert(movieFiles).values([
			{ id: oldId, movieId, relativePath: `${OLD}.mkv` },
			{ id: newId, movieId, relativePath: `${NEW}.mkv` }
		]);
		await testDb.db.insert(subtitles).values([
			{
				id: 'old-it',
				movieId,
				movieFileId: oldId,
				relativePath: `${OLD}.it.srt`,
				language: 'it',
				format: 'srt'
			},
			{ id: 'old-en-hi', movieId, relativePath: `${OLD}.en.hi.srt`, language: 'en', format: 'srt' },
			{
				id: 'new-it',
				movieId,
				movieFileId: newId,
				relativePath: `${NEW}.it.srt`,
				language: 'it',
				format: 'srt'
			}
		]);

		const result = await service.deleteMovieFile(oldId, movieId, false);

		expect(result.success).toBe(true);
		expect((await readdir(dir)).sort()).toEqual(
			[`${NEW}.it.srt`, `${NEW}.mkv`, `${NEW}.nfo`].sort()
		);
		expect(await subtitleIds()).toEqual(['new-it']);
	});

	it('episode upgrade to a same-named file (other extension): keeps the shared sidecars and rows', async () => {
		const STEM = 'Show (2018) - S01E01 - Pilot';
		const { seriesId, episodeId, dir } = await seedEpisode([
			`${STEM}.mkv`,
			`${STEM}.mp4`,
			`${STEM}.nfo`,
			`${STEM}.it.srt`,
			`${STEM}-thumb.jpg`
		]);
		const oldId = randomUUID();
		await testDb.db.insert(episodeFiles).values([
			{
				id: oldId,
				seriesId,
				seasonNumber: 1,
				episodeIds: [episodeId],
				relativePath: `Season 01/${STEM}.mkv`
			},
			{
				id: randomUUID(),
				seriesId,
				seasonNumber: 1,
				episodeIds: [episodeId],
				relativePath: `Season 01/${STEM}.mp4`
			}
		]);
		await testDb.db
			.insert(subtitles)
			.values({
				id: 'shared-it',
				episodeId,
				relativePath: `${STEM}.it.srt`,
				language: 'it',
				format: 'srt'
			});

		const result = await service.deleteEpisodeFile(oldId, seriesId, false);

		expect(result.success).toBe(true);
		expect((await readdir(dir)).sort()).toEqual(
			[`${STEM}.mp4`, `${STEM}.nfo`, `${STEM}.it.srt`, `${STEM}-thumb.jpg`].sort()
		);
		expect(await subtitleIds()).toEqual(['shared-it']);
	});

	it('episode upgrade with the recycle bin: old video and its sidecars go to .trash, rows dropped', async () => {
		const OLD = 'Show (2018) - S01E01 - Pilot [HDTV-720p]';
		const NEW = 'Show (2018) - S01E01 - Pilot [WEBDL-1080p]';
		const { seriesId, episodeId, dir } = await seedEpisode([
			`${OLD}.mkv`,
			`${OLD}.it.srt`,
			`${OLD}.en.ass`,
			`${OLD}-thumb.jpg`,
			`${NEW}.mkv`
		]);
		const oldId = randomUUID();
		await testDb.db.insert(episodeFiles).values([
			{
				id: oldId,
				seriesId,
				seasonNumber: 1,
				episodeIds: [episodeId],
				relativePath: `Season 01/${OLD}.mkv`
			},
			{
				id: randomUUID(),
				seriesId,
				seasonNumber: 1,
				episodeIds: [episodeId],
				relativePath: `Season 01/${NEW}.mkv`
			}
		]);
		await testDb.db.insert(subtitles).values([
			{ id: 'old-it', episodeId, relativePath: `${OLD}.it.srt`, language: 'it', format: 'srt' },
			{ id: 'old-en', episodeId, relativePath: `${OLD}.en.ass`, language: 'en', format: 'ass' }
		]);

		const result = await service.deleteEpisodeFile(oldId, seriesId, true);

		expect(result.success).toBe(true);
		expect(await readdir(dir)).toEqual([`${NEW}.mkv`]);
		expect((await readdir(join(rootDir, '.trash', 'Show (2018)', 'Season 01'))).sort()).toEqual(
			[`${OLD}.mkv`, `${OLD}.it.srt`, `${OLD}.en.ass`, `${OLD}-thumb.jpg`].sort()
		);
		expect(await subtitleIds()).toEqual([]);
	});
});

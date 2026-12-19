/**
 * DELETE /api/library/movies/[id]/files/[fileId] - sidecar cleanup.
 *
 * Deleting a movie file must also remove (or recycle, when the recycle bin is
 * enabled) that video's own sidecars - subtitles, -thumb image, .nfo - and the
 * subtitle rows pointing at them, without touching another quality version of
 * the same movie living in the same folder.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../../../../test/db-helper';
import { movieFiles, movies, rootFolders, subtitles } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/library/LibraryMediaEvents.js', () => ({
	libraryMediaEvents: { emitMovieUpdated: vi.fn() }
}));

const fileManagement = vi.hoisted(() => ({ recycleEnabled: false }));
vi.mock('#lib/server/settings/file-management.js', () => ({
	getFileManagementSettings: vi.fn(async () => ({ ...fileManagement }))
}));

const { DELETE } = await import('./+server');
const { eq } = await import('drizzle-orm');

const MOVIE_ID = 'movie-del-1';
const FILE_HD = 'file-del-hd';
const FILE_UHD = 'file-del-uhd';
const FOLDER = 'Movie (2020)';
const HD = 'Movie (2020) [Bluray-1080p]';
const UHD = 'Movie (2020) [Bluray-2160p]';

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'movie-file-delete-'));
	const folder = join(root, FOLDER);
	await mkdir(folder, { recursive: true });
	for (const name of [
		'poster.jpg',
		`${HD}.mkv`,
		`${HD}.nfo`,
		`${HD}.it.srt`,
		`${HD}.en.forced.srt`,
		`${HD}-thumb.jpg`,
		`${UHD}.mkv`,
		`${UHD}.nfo`,
		`${UHD}.it.srt`
	]) {
		await writeFile(join(folder, name), 'x');
	}

	const db = testDb.db;
	await db
		.insert(rootFolders)
		.values({ id: 'rf-mdel', name: 'Movies', path: root, mediaType: 'movie' });
	await db.insert(movies).values({
		id: MOVIE_ID,
		tmdbId: 5151,
		title: 'Movie',
		year: 2020,
		path: FOLDER,
		rootFolderId: 'rf-mdel',
		hasFile: true
	});
	await db.insert(movieFiles).values([
		{ id: FILE_HD, movieId: MOVIE_ID, relativePath: `${HD}.mkv` },
		{ id: FILE_UHD, movieId: MOVIE_ID, relativePath: `${UHD}.mkv` }
	]);
	await db.insert(subtitles).values([
		{
			id: 'sub-hd-it',
			movieId: MOVIE_ID,
			movieFileId: FILE_HD,
			relativePath: `${HD}.it.srt`,
			language: 'it',
			format: 'srt'
		},
		// Legacy row without a file link: matched by its name.
		{
			id: 'sub-hd-en-forced',
			movieId: MOVIE_ID,
			relativePath: `${HD}.en.forced.srt`,
			language: 'en',
			format: 'srt',
			isForced: true
		},
		{
			id: 'sub-uhd-it',
			movieId: MOVIE_ID,
			movieFileId: FILE_UHD,
			relativePath: `${UHD}.it.srt`,
			language: 'it',
			format: 'srt'
		}
	]);
});

afterEach(async () => {
	fileManagement.recycleEnabled = false;
	const db = testDb.db;
	await db.delete(subtitles);
	await db.delete(movieFiles);
	await db.delete(movies);
	await db.delete(rootFolders);
	await rm(root, { recursive: true, force: true });
});

afterAll(() => {
	destroyTestDb(testDb);
});

const UHD_LEFT = ['poster.jpg', `${UHD}.it.srt`, `${UHD}.mkv`, `${UHD}.nfo`].sort();

describe('DELETE /api/library/movies/[id]/files/[fileId]', () => {
	it("removes the deleted version's sidecars and subtitle rows, and nothing of the other version", async () => {
		const response = await DELETE({ params: { id: MOVIE_ID, fileId: FILE_HD } } as never);
		expect(response.status).toBe(200);

		expect((await readdir(join(root, FOLDER))).sort()).toEqual(UHD_LEFT);
		expect(existsSync(join(root, '.trash'))).toBe(false);

		const rows = await testDb.db.select({ id: subtitles.id }).from(subtitles);
		expect(rows.map((row) => row.id)).toEqual(['sub-uhd-it']);

		const movie = await testDb.db.select().from(movies).where(eq(movies.id, MOVIE_ID)).get();
		expect(movie?.hasFile).toBe(true);
	});

	it('moves the video and its sidecars to the recycle bin when it is enabled', async () => {
		fileManagement.recycleEnabled = true;

		const response = await DELETE({ params: { id: MOVIE_ID, fileId: FILE_HD } } as never);
		expect(response.status).toBe(200);

		expect((await readdir(join(root, '.trash', FOLDER))).sort()).toEqual(
			[`${HD}.mkv`, `${HD}.nfo`, `${HD}.it.srt`, `${HD}.en.forced.srt`, `${HD}-thumb.jpg`].sort()
		);
		expect((await readdir(join(root, FOLDER))).sort()).toEqual(UHD_LEFT);

		const rows = await testDb.db.select({ id: subtitles.id }).from(subtitles);
		expect(rows.map((row) => row.id)).toEqual(['sub-uhd-it']);
	});
});

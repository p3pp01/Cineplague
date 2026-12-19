/**
 * DELETE /api/library/episodes/[id]/files/[fileId] - sidecar cleanup.
 *
 * Deleting an episode file must also remove that video's own sidecars
 * (subtitles, -thumb image, .nfo) and the subtitle rows pointing at them.
 * Left behind, the subtitle scanner can attach the orphaned subtitles, by their
 * SxxExx marker, to the next file imported for the same episode.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../../../../test/db-helper';
import { episodeFiles, episodes, rootFolders, series, subtitles } from '#lib/server/db/schema.js';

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
	libraryMediaEvents: { emitLibraryDataChanged: vi.fn() }
}));

const fileManagement = vi.hoisted(() => ({ recycleEnabled: false }));
vi.mock('#lib/server/settings/file-management.js', () => ({
	getFileManagementSettings: vi.fn(async () => ({ ...fileManagement }))
}));

const { DELETE } = await import('./+server');
const { eq } = await import('drizzle-orm');

const SERIES_ID = 'series-del-1';
const EP1 = 'ep-del-1';
const EP2 = 'ep-del-2';
const FILE1 = 'file-del-1';
const FILE2 = 'file-del-2';
const STEM1 = 'Show (2018) - S01E01 - Pilot';
const STEM2 = 'Show (2018) - S01E02 - Second';

let root: string;

async function touch(path: string): Promise<void> {
	await writeFile(path, 'x');
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'ep-file-delete-'));
	const season = join(root, 'Show (2018)', 'Season 01');
	await mkdir(season, { recursive: true });
	for (const name of [
		`${STEM1}.mkv`,
		`${STEM1}.nfo`,
		`${STEM1}.it.srt`,
		`${STEM1}.en.ass`,
		`${STEM1}.en.hi.srt`,
		`${STEM1}-thumb.jpg`,
		`${STEM2}.mkv`,
		`${STEM2}.it.srt`,
		`${STEM2}-thumb.jpg`
	]) {
		await touch(join(season, name));
	}

	const db = testDb.db;
	await db.insert(rootFolders).values({ id: 'rf-del', name: 'TV', path: root, mediaType: 'tv' });
	await db.insert(series).values({
		id: SERIES_ID,
		tmdbId: 4242,
		title: 'Show',
		path: 'Show (2018)',
		rootFolderId: 'rf-del'
	});
	await db.insert(episodes).values([
		{ id: EP1, seriesId: SERIES_ID, seasonNumber: 1, episodeNumber: 1, hasFile: true },
		{ id: EP2, seriesId: SERIES_ID, seasonNumber: 1, episodeNumber: 2, hasFile: true }
	]);
	await db.insert(episodeFiles).values([
		{
			id: FILE1,
			seriesId: SERIES_ID,
			seasonNumber: 1,
			episodeIds: [EP1],
			relativePath: `Season 01/${STEM1}.mkv`
		},
		{
			id: FILE2,
			seriesId: SERIES_ID,
			seasonNumber: 1,
			episodeIds: [EP2],
			relativePath: `Season 01/${STEM2}.mkv`
		}
	]);
	await db.insert(subtitles).values([
		{
			id: 'sub-1-it',
			episodeId: EP1,
			relativePath: `${STEM1}.it.srt`,
			language: 'it',
			format: 'srt'
		},
		{
			id: 'sub-1-en',
			episodeId: EP1,
			relativePath: `${STEM1}.en.ass`,
			language: 'en',
			format: 'ass'
		},
		{
			id: 'sub-1-hi',
			episodeId: EP1,
			relativePath: `${STEM1}.en.hi.srt`,
			language: 'en',
			format: 'srt',
			isHearingImpaired: true
		},
		// Row whose file is already gone from disk: still the deleted video's sidecar.
		{
			id: 'sub-1-fr',
			episodeId: EP1,
			relativePath: `${STEM1}.fr.srt`,
			language: 'fr',
			format: 'srt'
		},
		{
			id: 'sub-2-it',
			episodeId: EP2,
			relativePath: `${STEM2}.it.srt`,
			language: 'it',
			format: 'srt'
		}
	]);
});

afterEach(async () => {
	fileManagement.recycleEnabled = false;
	const db = testDb.db;
	await db.delete(subtitles);
	await db.delete(episodeFiles);
	await db.delete(episodes);
	await db.delete(series);
	await db.delete(rootFolders);
	await rm(root, { recursive: true, force: true });
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('DELETE /api/library/episodes/[id]/files/[fileId]', () => {
	it("removes the deleted video's sidecars and subtitle rows, and nothing of the other episode", async () => {
		const response = await DELETE({ params: { id: EP1, fileId: FILE1 } } as never);
		expect(response.status).toBe(200);

		const left = (await readdir(join(root, 'Show (2018)', 'Season 01'))).sort();
		expect(left).toEqual([`${STEM2}-thumb.jpg`, `${STEM2}.it.srt`, `${STEM2}.mkv`].sort());

		const rows = await testDb.db.select({ id: subtitles.id }).from(subtitles);
		expect(rows.map((row) => row.id)).toEqual(['sub-2-it']);

		const episode = await testDb.db.select().from(episodes).where(eq(episodes.id, EP1)).get();
		expect(episode?.hasFile).toBe(false);
	});

	it('removes the emptied season folder once the last video and its sidecars are gone', async () => {
		expect((await DELETE({ params: { id: EP1, fileId: FILE1 } } as never)).status).toBe(200);
		expect((await DELETE({ params: { id: EP2, fileId: FILE2 } } as never)).status).toBe(200);

		expect(await readdir(join(root, 'Show (2018)'))).toEqual([]);
		expect(await testDb.db.select().from(subtitles)).toEqual([]);
	});
	it('moves the video and its sidecars to the recycle bin when it is enabled', async () => {
		fileManagement.recycleEnabled = true;

		const response = await DELETE({ params: { id: EP1, fileId: FILE1 } } as never);
		expect(response.status).toBe(200);

		const trash = join(root, '.trash', 'Show (2018)', 'Season 01');
		expect((await readdir(trash)).sort()).toEqual(
			[
				`${STEM1}.mkv`,
				`${STEM1}.nfo`,
				`${STEM1}.it.srt`,
				`${STEM1}.en.ass`,
				`${STEM1}.en.hi.srt`,
				`${STEM1}-thumb.jpg`
			].sort()
		);
		expect(existsSync(join(root, 'Show (2018)', 'Season 01', `${STEM1}.mkv`))).toBe(false);
		expect((await readdir(join(root, 'Show (2018)', 'Season 01'))).sort()).toEqual(
			[`${STEM2}-thumb.jpg`, `${STEM2}.it.srt`, `${STEM2}.mkv`].sort()
		);
		const rows = await testDb.db.select({ id: subtitles.id }).from(subtitles);
		expect(rows.map((row) => row.id)).toEqual(['sub-2-it']);
	});

	it('deletes the files outright when the recycle bin is disabled', async () => {
		await DELETE({ params: { id: EP1, fileId: FILE1 } } as never);

		expect(existsSync(join(root, '.trash'))).toBe(false);
	});
});

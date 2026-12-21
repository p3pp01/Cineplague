import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	purgeRecycleBin,
	recordRecycled,
	RECYCLE_BIN_FOLDER,
	RECYCLE_LEDGER_FILE
} from './recycle-bin.js';
import { recycleDirectoryWithinRoot, recycleFilesWithinRoot } from './delete-helpers.js';

const DAY = 24 * 60 * 60 * 1000;

let root: string;
let bin: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'recycle-bin-'));
	bin = join(root, RECYCLE_BIN_FOLDER);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function put(path: string, body = 'x'): Promise<void> {
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(path, body);
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function ledger(): Promise<Record<string, string>> {
	return JSON.parse(await readFile(join(bin, RECYCLE_LEDGER_FILE), 'utf8'));
}

describe('recycle bin ledger', () => {
	it('records items moved in by the delete helpers', async () => {
		await put(join(root, 'Show/Season 01/ep1.mkv'));
		await put(join(root, 'Movie/movie.mkv'));
		await recycleFilesWithinRoot(root, ['Show/Season 01/ep1.mkv']);
		await recycleDirectoryWithinRoot(root, 'Movie');

		expect(Object.keys(await ledger()).sort()).toEqual(['Movie', 'Show/Season 01/ep1.mkv']);
	});

	it('ignores paths outside the bin', async () => {
		await mkdir(bin, { recursive: true });
		await recordRecycled(root, join(root, 'elsewhere.mkv'));
		expect(await exists(join(bin, RECYCLE_LEDGER_FILE))).toBe(false);
	});
});

describe('purgeRecycleBin', () => {
	it('deletes items older than the retention period and keeps newer ones', async () => {
		const now = new Date('2026-12-21T00:00:00Z');
		await put(join(bin, 'Show/Season 01/old.mkv'), 'old!');
		await put(join(bin, 'Show/Season 01/new.mkv'));
		await recordRecycled(
			root,
			join(bin, 'Show/Season 01/old.mkv'),
			new Date(now.getTime() - 8 * DAY)
		);
		await recordRecycled(
			root,
			join(bin, 'Show/Season 01/new.mkv'),
			new Date(now.getTime() - 2 * DAY)
		);

		const result = await purgeRecycleBin(root, 7, now);

		expect(result).toEqual({ deleted: 1, bytes: 4, adopted: 0 });
		expect(await exists(join(bin, 'Show/Season 01/old.mkv'))).toBe(false);
		expect(await exists(join(bin, 'Show/Season 01/new.mkv'))).toBe(true);
		expect(Object.keys(await ledger())).toEqual(['Show/Season 01/new.mkv']);
	});

	it('deletes a whole recycled folder by the time the folder was recycled', async () => {
		const now = new Date('2026-12-21T00:00:00Z');
		await put(join(bin, 'Movie (2020)/movie.mkv'));
		await put(join(bin, 'Movie (2020)/extras/trailer.mkv'));
		await recordRecycled(root, join(bin, 'Movie (2020)'), new Date(now.getTime() - 30 * DAY));

		const result = await purgeRecycleBin(root, 7, now);

		expect(result.deleted).toBe(1);
		expect(result.adopted).toBe(0);
		expect(await exists(join(bin, 'Movie (2020)'))).toBe(false);
	});

	it('adopts unknown items with a fresh stamp instead of deleting them', async () => {
		const now = new Date('2026-12-21T00:00:00Z');
		await put(join(bin, 'Legacy/ep.mkv'));

		const first = await purgeRecycleBin(root, 7, now);
		expect(first).toEqual({ deleted: 0, bytes: 0, adopted: 1 });
		expect(await exists(join(bin, 'Legacy/ep.mkv'))).toBe(true);

		const later = await purgeRecycleBin(root, 7, new Date(now.getTime() + 8 * DAY));
		expect(later.deleted).toBe(1);
		expect(await exists(join(bin, 'Legacy'))).toBe(false);
	});

	it('keeps everything when the retention is 0', async () => {
		const now = new Date('2026-12-21T00:00:00Z');
		await put(join(bin, 'Show/ep.mkv'));
		await recordRecycled(root, join(bin, 'Show/ep.mkv'), new Date(now.getTime() - 365 * DAY));

		expect((await purgeRecycleBin(root, 0, now)).deleted).toBe(0);
		expect(await exists(join(bin, 'Show/ep.mkv'))).toBe(true);
	});

	it('forgets ledger entries whose item was restored by hand', async () => {
		const now = new Date('2026-12-21T00:00:00Z');
		await put(join(bin, 'Show/ep.mkv'));
		await recordRecycled(root, join(bin, 'Show/ep.mkv'), now);
		await rm(join(bin, 'Show/ep.mkv'));

		await purgeRecycleBin(root, 7, now);
		expect(await ledger()).toEqual({});
	});

	it('does nothing when the root has no bin', async () => {
		expect(await purgeRecycleBin(root, 7)).toEqual({ deleted: 0, bytes: 0, adopted: 0 });
		expect(await exists(bin)).toBe(false);
	});
});

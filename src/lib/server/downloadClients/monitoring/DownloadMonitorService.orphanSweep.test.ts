/**
 * The stalled-orphan sweep (UP-08 / STO-06): a stalled torrent in one of our
 * categories with no active queue row is removed WITH its data after the
 * stalled timeout. The category alone must not make a torrent ours - a
 * qBittorrent shared with Radarr, Sonarr or a person holds torrents in
 * "movies"/"tv" that Cinephage never added.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper';
import {
	acquisitionIntents,
	downloadClients,
	downloadHistory,
	downloadQueue,
	stalledOrphanTracking
} from '#lib/server/db/schema.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const addToBlocklist = vi.fn().mockResolvedValue(undefined);
vi.mock('#lib/server/monitoring/specifications/BlocklistSpecification.js', () => ({
	blocklistService: { addToBlocklist }
}));

const CLIENT_ID = randomUUID();
const removeDownload = vi.fn().mockResolvedValue(undefined);
const getDownloads = vi.fn();
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: vi.fn().mockResolvedValue([
			{
				client: {
					id: CLIENT_ID,
					name: 'qBittorrent',
					tvCategory: 'tv',
					movieCategory: 'movies',
					categoryMap: { movie: 'movies', tv: 'tv' }
				},
				instance: { getDownloads, removeDownload }
			}
		]),
		getClientInstance: vi.fn().mockResolvedValue({ removeDownload })
	})
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const FIFTEEN_DAYS_MS = 15 * 24 * 60 * 60_000;

function stalledTorrent(hash: string, category = 'movies') {
	return {
		hash,
		name: `Torrent ${hash}`,
		category,
		status: 'stalled',
		progress: 0.95,
		ratio: 0,
		canBeRemoved: false
	};
}

/** Pretend the sweep first saw the torrent stalled long enough ago to time out. */
async function stalledSinceLongAgo(hash: string) {
	await testDb.db.insert(stalledOrphanTracking).values({
		downloadClientId: CLIENT_ID,
		infoHash: hash.toLowerCase(),
		firstStalledAt: new Date(Date.now() - FIFTEEN_DAYS_MS).toISOString()
	});
}

async function sweep() {
	return getDownloadMonitor().cleanupOrphanedDownloads(false);
}

beforeAll(async () => {
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'qBittorrent',
		implementation: 'qbittorrent',
		host: 'localhost',
		port: 8080
	});
});

beforeEach(async () => {
	vi.clearAllMocks();
	await testDb.db.delete(stalledOrphanTracking);
	await testDb.db.delete(downloadQueue);
	await testDb.db.delete(downloadHistory);
	await testDb.db.delete(acquisitionIntents);
});

afterAll(() => destroyTestDb(testDb));

describe('stalled-orphan sweep ownership', () => {
	it('leaves a stalled torrent Cinephage never added alone, even in its category', async () => {
		const hash = 'AAAA1111';
		getDownloads.mockResolvedValue([stalledTorrent(hash)]);
		await stalledSinceLongAgo(hash);

		const result = await sweep();

		expect(removeDownload).not.toHaveBeenCalled();
		expect(addToBlocklist).not.toHaveBeenCalled();
		expect(result.skipped).toEqual([
			expect.objectContaining({ hash, reason: 'Not added by Cineplague' })
		]);
	});

	it('does not start a timer for a torrent it does not own', async () => {
		getDownloads.mockResolvedValue([stalledTorrent('BBBB2222', 'tv')]);

		await sweep();

		expect(await testDb.db.select().from(stalledOrphanTracking)).toEqual([]);
	});

	it('removes a timed-out stalled torrent it grabbed before (history row)', async () => {
		const hash = 'CCCC3333';
		await testDb.db.insert(downloadHistory).values({
			title: 'Movie.2024.1080p',
			downloadId: hash.toLowerCase(),
			infoHash: hash.toLowerCase(),
			protocol: 'torrent',
			status: 'failed'
		});
		getDownloads.mockResolvedValue([stalledTorrent(hash)]);
		await stalledSinceLongAgo(hash);

		await sweep();

		expect(removeDownload).toHaveBeenCalledWith(hash, true);
	});

	it('removes a timed-out stalled torrent whose queue row was already closed', async () => {
		const hash = 'DDDD4444';
		await testDb.db.insert(downloadQueue).values({
			downloadClientId: CLIENT_ID,
			downloadId: hash,
			infoHash: hash.toLowerCase(),
			title: 'Show.S01E01.1080p',
			protocol: 'torrent',
			status: 'removed'
		});
		getDownloads.mockResolvedValue([stalledTorrent(hash, 'tv')]);
		await stalledSinceLongAgo(hash);

		await sweep();

		expect(removeDownload).toHaveBeenCalledWith(hash, true);
	});

	it('recognizes a torrent from its acquisition intent', async () => {
		const hash = 'EEEE5555';
		await testDb.db.insert(acquisitionIntents).values({
			mediaType: 'movie',
			qualitySlot: 'default',
			protocol: 'torrent',
			releaseTitle: 'Movie.2024.1080p',
			source: 'automatic',
			identityKind: 'info_hash',
			identityValue: hash.toLowerCase()
		});
		getDownloads.mockResolvedValue([stalledTorrent(hash)]);
		await stalledSinceLongAgo(hash);

		await sweep();

		expect(removeDownload).toHaveBeenCalledWith(hash, true);
	});
});

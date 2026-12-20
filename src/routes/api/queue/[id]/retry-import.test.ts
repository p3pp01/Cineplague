import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	selectResults: [] as unknown[],
	updates: [] as Array<Record<string, unknown>>,
	getClientInstance: vi.fn(),
	getDownloads: vi.fn(),
	getContentPath: vi.fn(),
	isSafeRecoveryCandidate: vi.fn(),
	requestImport: vi.fn(),
	loggerError: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: vi.fn(() => ({
			from: vi.fn(() => ({
				where: vi.fn(() => ({
					get: vi.fn(async () => mocks.selectResults.shift())
				}))
			}))
		})),
		update: vi.fn(() => ({
			set: vi.fn((values: Record<string, unknown>) => {
				mocks.updates.push(values);
				return { where: vi.fn(async () => ({ changes: 1 })) };
			})
		}))
	}
}));

vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	downloadMonitor: {},
	getContentPath: mocks.getContentPath,
	buildTorrentRecoveryPath: vi.fn(),
	isSafeRecoveryCandidate: mocks.isSafeRecoveryCandidate
}));

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: mocks.getClientInstance,
		getClient: vi.fn()
	})
}));

vi.mock('#lib/server/downloadClients/import/index.js', () => ({
	getImportService: () => ({ requestImport: mocks.requestImport })
}));

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: mocks.loggerError,
		debug: vi.fn()
	}),
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}));

const HASH = '868b6a6525ee02773bc9f985051144217382fad0';
const OUTPUT_PATH = '/data/downloads/tv/Show.S01E08.REPACK.1080p.WEB-DL.mkv';

/** A torrent whose automatic import budget ran out (the ENAMETOOLONG case). */
function exhaustedImportItem(overrides: Record<string, unknown> = {}) {
	return {
		id: 'queue-1',
		downloadClientId: 'client-qbit-1',
		downloadId: HASH,
		infoHash: HASH,
		title: 'Show S01E08 REPACK 1080p WEB-DL',
		protocol: 'torrent',
		status: 'failed',
		progress: '1',
		size: 645957633,
		movieId: null,
		seriesId: 'series-1',
		episodeIds: ['episode-8'],
		seasonNumber: 1,
		outputPath: OUTPUT_PATH,
		clientDownloadPath: OUTPUT_PATH,
		completedAt: '2026-12-19T19:43:00.000Z',
		errorMessage: 'Import failed after 11 attempts',
		importAttempts: 10,
		...overrides
	};
}

function postRetry() {
	return import('./retry/+server').then(({ POST }) =>
		POST({
			params: { id: 'queue-1' },
			locals: { user: { id: 'admin-1', role: 'admin' } }
		} as never)
	);
}

async function captureRouteError(run: () => unknown | Promise<unknown>): Promise<unknown> {
	try {
		await run();
		return undefined;
	} catch (error) {
		return error;
	}
}

describe('POST /api/queue/[id]/retry - import retry', () => {
	// The first import of the route pulls in the acquisition and import
	// services; cold, on a small runner, it outlasts the default 15 s test
	// timeout, which then fails whichever test happens to run first.
	beforeAll(async () => {
		await import('./retry/+server');
		await import('./+server');
	}, 120_000);

	beforeEach(() => {
		mocks.selectResults.length = 0;
		mocks.updates.length = 0;
		mocks.getDownloads.mockReset().mockResolvedValue([
			{
				id: HASH,
				hash: HASH,
				name: 'Show S01E08 REPACK 1080p WEB-DL',
				progress: 1,
				status: 'seeding',
				size: 645957633,
				savePath: '/downloads/tv',
				contentPath: '/downloads/tv/Show.S01E08.REPACK.1080p.WEB-DL.mkv'
			}
		]);
		mocks.getClientInstance.mockReset().mockResolvedValue({ getDownloads: mocks.getDownloads });
		mocks.getContentPath.mockReset().mockReturnValue(OUTPUT_PATH);
		mocks.isSafeRecoveryCandidate.mockReset().mockResolvedValue(true);
		mocks.requestImport.mockReset().mockResolvedValue({ status: 'queued' });
		mocks.loggerError.mockReset();
	});

	it('retries an import whose automatic attempts are exhausted and starts a fresh budget', async () => {
		mocks.selectResults.push(
			exhaustedImportItem(),
			{
				id: 'client-qbit-1',
				downloadPathLocal: '/data/downloads',
				downloadPathRemote: '/downloads'
			},
			exhaustedImportItem({ status: 'completed', importAttempts: 0 })
		);

		const response = await postRetry();

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toMatchObject({
			success: true,
			retryMode: 'import'
		});
		expect(mocks.updates).toHaveLength(1);
		expect(mocks.updates[0]).toMatchObject({
			status: 'completed',
			outputPath: OUTPUT_PATH,
			errorMessage: null,
			importAttempts: 0
		});
		expect(mocks.requestImport).toHaveBeenCalledWith('queue-1');
	});

	it('returns the import refusal as a 400 with its reason instead of a generic 500', async () => {
		mocks.selectResults.push(exhaustedImportItem(), {
			id: 'client-qbit-1',
			downloadPathLocal: '/data/downloads',
			downloadPathRemote: '/downloads'
		});
		mocks.requestImport.mockResolvedValue({
			status: 'failed',
			reason: 'Series not found in library'
		});

		const routeError = await captureRouteError(postRetry);

		expect(routeError).toMatchObject({
			status: 400,
			body: { message: 'Series not found in library' }
		});
		expect(mocks.loggerError).not.toHaveBeenCalled();
	});

	it('still refuses an item that is not failed with its own 400 reason', async () => {
		mocks.selectResults.push(exhaustedImportItem({ status: 'seeding-imported' }));

		const routeError = await captureRouteError(postRetry);

		expect(routeError).toMatchObject({
			status: 400,
			body: { message: 'Cannot retry download with status: seeding-imported' }
		});
		expect(mocks.requestImport).not.toHaveBeenCalled();
	});
});

import { describe, it, expect, vi } from 'vitest';
import type { QueueStats } from '#lib/types/queue.js';

const stats: QueueStats = {
	totalCount: 3,
	queuedCount: 1,
	downloadingCount: 1,
	stalledCount: 0,
	awaitingCount: 0,
	seedingCount: 0,
	pausedCount: 0,
	completedCount: 0,
	postprocessingCount: 0,
	importingCount: 0,
	failedCount: 1,
	totalSizeBytes: 0,
	totalDownloadSpeed: 0,
	totalUploadSpeed: 0
};

const getStats = vi.hoisted(() => vi.fn());
const getLatestFailureAt = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	downloadMonitor: { getStats, getLatestFailureAt }
}));

import { GET } from './+server.js';

describe('GET /api/queue/stats', () => {
	it('returns the download monitor counters without the item list', async () => {
		getStats.mockResolvedValue(stats);
		getLatestFailureAt.mockResolvedValue('2026-12-19T22:35:56.062Z');

		const response = await GET({} as Parameters<typeof GET>[0]);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body).toEqual({
			success: true,
			data: { stats, latestFailedAt: '2026-12-19T22:35:56.062Z' }
		});
		expect(getStats).toHaveBeenCalledTimes(1);
	});

	it('returns a null latestFailedAt when the history has no failures', async () => {
		getStats.mockResolvedValue(stats);
		getLatestFailureAt.mockResolvedValue(null);

		const response = await GET({} as Parameters<typeof GET>[0]);
		const body = await response.json();

		expect(body.data.latestFailedAt).toBeNull();
	});
});

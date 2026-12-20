import type { RequestHandler } from './$types';
import { downloadMonitor } from '#lib/server/downloadClients/monitoring/index.js';

/**
 * GET /api/queue/stats
 *
 * Queue counters only, without the item list: cheap enough for the app shell
 * to poll for its Activity badge and tab-title counter. latestFailedAt is when
 * the most recent failed download entered the history, so the shell can flag
 * failures newer than the user's last visit to Activity.
 */
export const GET: RequestHandler = async () => {
	const [stats, latestFailedAt] = await Promise.all([
		downloadMonitor.getStats(),
		downloadMonitor.getLatestFailureAt()
	]);
	return Response.json({ success: true, data: { stats, latestFailedAt } });
};

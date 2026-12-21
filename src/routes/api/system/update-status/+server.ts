import type { RequestHandler } from './$types.js';
import { createChildLogger } from '#lib/logging/index.js';
import { getUpdateStatus } from '#lib/server/diagnostics/update-status.js';

const logger = createChildLogger({ logDomain: 'system' as const });

/** The running commit compared with the head of the fork's `main`. */
export const GET: RequestHandler = async () => {
	try {
		const status = await getUpdateStatus();
		return Response.json(
			{ success: true, ...status },
			{ headers: { 'cache-control': 'no-store, no-cache, must-revalidate' } }
		);
	} catch (err) {
		logger.error({ err }, 'Failed to check for updates');
		return Response.json({ success: false, error: 'Failed to check for updates' }, { status: 502 });
	}
};

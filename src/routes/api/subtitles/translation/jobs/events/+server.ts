import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { createSSEStream } from '#lib/server/sse.js';
import {
	ACTIVE_STATUSES,
	subtitleTranslationJobService
} from '#lib/server/subtitles/translation/service/jobs.js';
import { describeTranslationJobs } from '#lib/server/subtitles/translation/service/api.js';

/**
 * GET /api/subtitles/translation/jobs/events (SSE)
 * Sends the active jobs on every change, plus a refresh every 5 s.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const service = subtitleTranslationJobService;
	return createSSEStream(async (send) => {
		let closed = false;
		let pending: ReturnType<typeof setTimeout> | null = null;
		const publish = () => {
			if (closed) return;
			send(
				'jobs',
				describeTranslationJobs(service.list({ statuses: ACTIVE_STATUSES, limit: 500 }))
			);
		};
		// Progress updates come in bursts: send at most every 500 ms.
		const onUpdated = () => {
			if (pending) return;
			pending = setTimeout(() => {
				pending = null;
				publish();
			}, 500);
		};
		publish();
		service.events.on('updated', onUpdated);
		const interval = setInterval(publish, 5000);
		return () => {
			closed = true;
			service.events.off('updated', onUpdated);
			clearInterval(interval);
			if (pending) clearTimeout(pending);
		};
	});
};

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { subtitleTranslationJobService } from '#lib/server/subtitles/translation/service/jobs.js';

/** POST /api/subtitles/translation/jobs/[id]/retry: back in the queue. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const result = subtitleTranslationJobService.retry(event.params.id);
	if (result === 'not_found') return Response.json({ error: 'Job not found' }, { status: 404 });
	if (result === 'not_retryable') {
		return Response.json({ error: 'This job cannot be retried now' }, { status: 409 });
	}
	return Response.json({ success: true, result });
};

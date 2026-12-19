import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { subtitleTranslationJobService } from '#lib/server/subtitles/translation/service/jobs.js';

/** GET /api/subtitles/translation/jobs/[id] */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const job = subtitleTranslationJobService.getJob(event.params.id);
	if (!job) return Response.json({ error: 'Job not found' }, { status: 404 });
	return Response.json(job);
};

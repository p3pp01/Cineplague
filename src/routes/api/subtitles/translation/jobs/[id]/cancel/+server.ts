import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getSubtitleTranslationWorker } from '#lib/server/subtitles/translation/service/SubtitleTranslationWorker.js';

/** POST /api/subtitles/translation/jobs/[id]/cancel */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const result = getSubtitleTranslationWorker().cancel(event.params.id);
	if (result === 'not_found') return Response.json({ error: 'Job not found' }, { status: 404 });
	return Response.json({ success: true, result });
};

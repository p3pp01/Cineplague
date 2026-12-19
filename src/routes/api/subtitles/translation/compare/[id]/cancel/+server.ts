import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getSubtitleComparisonRunner } from '#lib/server/subtitles/translation/compare/runner.js';

/** POST /api/subtitles/translation/compare/[id]/cancel */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const result = getSubtitleComparisonRunner().cancel(event.params.id);
	if (result === 'not_found') return Response.json({ error: 'Test not found' }, { status: 404 });
	return Response.json({ success: true, result });
};

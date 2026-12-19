import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { listTitleCandidates } from '#lib/server/subtitles/translation/compare/setup.js';

/** GET /api/subtitles/translation/compare/candidates?target=it&q=frieren: possible test titles. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const target = event.url.searchParams.get('target');
	if (!target) return Response.json({ error: 'target is required' }, { status: 400 });
	const candidates = await listTitleCandidates({
		targetLanguage: target,
		query: event.url.searchParams.get('q') ?? undefined,
		limit: 40
	});
	return Response.json({
		success: true,
		candidates: candidates.map(({ group: _group, ...c }) => c)
	});
};

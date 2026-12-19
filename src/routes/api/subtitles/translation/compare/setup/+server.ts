import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { comparisonSetup } from '#lib/server/subtitles/translation/compare/setup.js';

/** GET /api/subtitles/translation/compare/setup?target=it: backends, suggested titles and judges. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const target = event.url.searchParams.get('target') ?? undefined;
	return Response.json({ success: true, setup: await comparisonSetup(target) });
};

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	planItemView,
	planScope,
	translationScopeSchema
} from '#lib/server/subtitles/translation/service/api.js';

/**
 * POST /api/subtitles/translation/estimate
 * What "Translate with AI" would do for a movie, an episode, a season or a
 * series: items, chosen sources, skips with their reason, estimated cost.
 * Nothing is queued.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const scope = await parseBody(event.request, translationScopeSchema);
	const plan = await planScope(scope);
	return Response.json({ success: true, ...plan, items: plan.items.map(planItemView) });
};

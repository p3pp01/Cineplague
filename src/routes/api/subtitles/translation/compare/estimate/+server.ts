import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	comparisonInputSchema,
	inputErrorResponse
} from '#lib/server/subtitles/translation/compare/api.js';
import {
	estimateComparison,
	resolveComparison
} from '#lib/server/subtitles/translation/compare/setup.js';

/** POST /api/subtitles/translation/compare/estimate: cost of a test, per model and total. Nothing starts. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const input = await parseBody(event.request, comparisonInputSchema);
	try {
		const settings = await resolveComparison(input);
		return Response.json({ success: true, estimate: await estimateComparison(settings) });
	} catch (error) {
		return inputErrorResponse(error);
	}
};

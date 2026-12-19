import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	comparisonInputSchema,
	inputErrorResponse
} from '#lib/server/subtitles/translation/compare/api.js';
import { getSubtitleComparisonRunner } from '#lib/server/subtitles/translation/compare/runner.js';
import {
	estimateComparison,
	resolveComparison,
	spendingCap
} from '#lib/server/subtitles/translation/compare/setup.js';
import {
	comparisonListItem,
	comparisonStore,
	comparisonView
} from '#lib/server/subtitles/translation/compare/store.js';

/** GET /api/subtitles/translation/compare: the history of tests, newest first. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const limit = Number(event.url.searchParams.get('limit')) || 50;
	return Response.json({
		success: true,
		comparisons: comparisonStore.list(Math.min(limit, 200)).map(comparisonListItem)
	});
};

/**
 * POST /api/subtitles/translation/compare: start a test. The user saw the
 * estimate first (POST …/compare/estimate); the estimate is made again here,
 * and a test that would break the monthly budget does not start.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const input = await parseBody(event.request, comparisonInputSchema);
	try {
		const settings = await resolveComparison(input);
		const estimate = await estimateComparison(settings);
		if (estimate.overBudget) {
			return Response.json(
				{ error: "The test would go over this month's AI translation budget", estimate },
				{ status: 409 }
			);
		}
		const row = comparisonStore.create(
			{ ...settings, capUsd: spendingCap(estimate) },
			estimate.totalUsd
		);
		getSubtitleComparisonRunner().wake();
		return Response.json({ success: true, comparison: comparisonView(row) }, { status: 202 });
	} catch (error) {
		return inputErrorResponse(error);
	}
};

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	describeTranslationJobs,
	enqueueScopePlan,
	planScope,
	translationScopeSchema
} from '#lib/server/subtitles/translation/service/api.js';
import {
	subtitleTranslationJobService,
	type TranslationJobStatus
} from '#lib/server/subtitles/translation/service/jobs.js';

/** GET /api/subtitles/translation/jobs?status=queued,running&limit=100 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const statuses = event.url.searchParams.get('status')?.split(',').filter(Boolean) as
		TranslationJobStatus[] | undefined;
	const limit = Number(event.url.searchParams.get('limit')) || 200;
	const jobs = subtitleTranslationJobService.list({ statuses, limit: Math.min(limit, 1000) });
	return Response.json({ success: true, jobs: describeTranslationJobs(jobs) });
};

/**
 * POST /api/subtitles/translation/jobs
 * Queue "Translate with AI" for a movie, an episode, a season or a series.
 * The user saw the estimate first (POST …/estimate).
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const scope = await parseBody(event.request, translationScopeSchema);
	const plan = await planScope(scope);
	const queued = enqueueScopePlan(plan, 'manual');
	return Response.json(
		{
			success: true,
			queued: queued.filter((q) => !q.existing).map((q) => q.jobId),
			alreadyQueued: queued.filter((q) => q.existing).map((q) => q.jobId),
			skipped: plan.items
				.filter((i) => i.skip)
				.map((i) => ({
					movieId: i.movieId,
					episodeId: i.episodeId,
					requirementKey: i.requirementKey,
					reason: i.skip
				})),
			estimatedCostUsd: plan.estimatedCostUsd
		},
		{ status: 202 }
	);
};

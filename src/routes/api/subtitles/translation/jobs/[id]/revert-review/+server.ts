import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { revertReview } from '#lib/server/subtitles/translation/service/review-revert.js';

/**
 * POST /api/subtitles/translation/jobs/[id]/revert-review: put back, in the
 * saved subtitle, the lines as they were before the review.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const result = await revertReview(event.params.id);
	switch (result.status) {
		case 'reverted':
			return Response.json({ success: true, ...result });
		case 'not_found':
			return Response.json({ error: 'Job not found' }, { status: 404 });
		case 'nothing_to_revert':
			return Response.json(
				{ error: 'This job has no review corrections to undo' },
				{ status: 409 }
			);
		case 'subtitle_gone':
			return Response.json(
				{ error: 'The subtitle this job wrote is gone or was replaced' },
				{ status: 409 }
			);
		case 'unchanged':
			return Response.json(
				{ error: 'The corrected lines were changed since; nothing was undone' },
				{ status: 409 }
			);
	}
};

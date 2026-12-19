import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { inputErrorResponse } from '#lib/server/subtitles/translation/compare/api.js';
import { useContestantAsDefault } from '#lib/server/subtitles/translation/compare/setup.js';
import { comparisonStore } from '#lib/server/subtitles/translation/compare/store.js';
import { redactBackend } from '#lib/server/subtitles/translation/service/backends-store.js';

const bodySchema = z.object({ contestant: z.string().min(1) });

/**
 * POST /api/subtitles/translation/compare/[id]/use-default
 * The contestant's backend becomes the first, with the test's model and effort.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { contestant } = await parseBody(event.request, bodySchema);
	const row = comparisonStore.get(event.params.id);
	if (!row) return Response.json({ error: 'Test not found' }, { status: 404 });
	const model = row.settings.contestants.find((c) => c.key === contestant);
	if (!model) return Response.json({ error: 'Model not found in this test' }, { status: 404 });
	try {
		return Response.json({ success: true, backend: redactBackend(useContestantAsDefault(model)) });
	} catch (error) {
		return inputErrorResponse(error);
	}
};

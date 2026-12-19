import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	comparisonStore,
	comparisonView
} from '#lib/server/subtitles/translation/compare/store.js';

/** GET /api/subtitles/translation/compare/[id]: settings, progress and results. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const row = comparisonStore.get(event.params.id);
	if (!row) return Response.json({ error: 'Test not found' }, { status: 404 });
	return Response.json({ success: true, comparison: comparisonView(row) });
};

/** DELETE /api/subtitles/translation/compare/[id]: remove a finished test and its files. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const row = comparisonStore.get(event.params.id);
	if (!row) return Response.json({ error: 'Test not found' }, { status: 404 });
	if (row.status === 'queued' || row.status === 'running') {
		return Response.json({ error: 'Cancel the test before deleting it' }, { status: 409 });
	}
	comparisonStore.delete(row.id);
	return Response.json({ success: true });
};

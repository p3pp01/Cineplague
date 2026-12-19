import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	getBackendRow,
	testBackend
} from '#lib/server/subtitles/translation/service/backends-store.js';

/** POST /api/subtitles/translation/backends/[id]/test: one tiny real request. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const row = getBackendRow(event.params.id);
	if (!row) return Response.json({ error: 'Backend not found' }, { status: 404 });
	return Response.json({ success: true, result: await testBackend(row) });
};

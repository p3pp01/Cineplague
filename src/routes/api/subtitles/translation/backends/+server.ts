import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	createBackendRow,
	listBackends,
	redactBackend,
	type TranslationBackendInput
} from '#lib/server/subtitles/translation/service/backends-store.js';
import { backendCreateSchema } from '#lib/server/subtitles/translation/service/api.js';

/** GET /api/subtitles/translation/backends: the AI backends, keys redacted. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	return Response.json({ success: true, backends: listBackends().map(redactBackend) });
};

/** POST /api/subtitles/translation/backends: add a backend. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const input = await parseBody(event.request, backendCreateSchema);
	const row = createBackendRow(input as TranslationBackendInput);
	return Response.json({ success: true, backend: redactBackend(row) }, { status: 201 });
};

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	BackendKeyRequiredError,
	deleteBackendRow,
	redactBackend,
	updateBackendRow,
	type TranslationBackendInput
} from '#lib/server/subtitles/translation/service/backends-store.js';
import { backendUpdateSchema } from '#lib/server/subtitles/translation/service/api.js';

/** PUT /api/subtitles/translation/backends/[id]: edit; `[REDACTED]` keeps the saved key. */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const input = await parseBody(event.request, backendUpdateSchema);
	let row;
	try {
		row = updateBackendRow(event.params.id, input as Partial<TranslationBackendInput>);
	} catch (error) {
		if (error instanceof BackendKeyRequiredError) {
			return Response.json({ error: error.message }, { status: 400 });
		}
		throw error;
	}
	if (!row) return Response.json({ error: 'Backend not found' }, { status: 404 });
	return Response.json({ success: true, backend: redactBackend(row) });
};

/** DELETE /api/subtitles/translation/backends/[id] */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	if (!deleteBackendRow(event.params.id)) {
		return Response.json({ error: 'Backend not found' }, { status: 404 });
	}
	return Response.json({ success: true });
};

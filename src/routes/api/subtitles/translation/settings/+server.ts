import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { subtitleTranslationJobService } from '#lib/server/subtitles/translation/service/jobs.js';
import {
	getTranslationSettings,
	updateTranslationSettings,
	type SubtitleTranslationSettingsPatch
} from '#lib/server/subtitles/translation/service/settings.js';
import { translationSettingsSchema } from '#lib/server/subtitles/translation/service/api.js';

/** GET /api/subtitles/translation/settings, with this month's spending. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	return Response.json({
		success: true,
		settings: getTranslationSettings(),
		monthSpendUsd: subtitleTranslationJobService.monthSpendUsd()
	});
};

/** PUT /api/subtitles/translation/settings */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const patch = await parseBody(event.request, translationSettingsSchema);
	return Response.json({
		success: true,
		settings: updateTranslationSettings(patch as SubtitleTranslationSettingsPatch)
	});
};

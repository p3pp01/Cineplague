import type { PageServerLoad } from './$types';
import { MODEL_PRICES } from '#lib/server/subtitles/translation/pricing.js';
import {
	listBackends,
	redactBackend
} from '#lib/server/subtitles/translation/service/backends-store.js';
import { subtitleTranslationJobService } from '#lib/server/subtitles/translation/service/jobs.js';
import { getTranslationSettings } from '#lib/server/subtitles/translation/service/settings.js';

/** Models with a known price, by service, for the model field's suggestions. */
function knownModels(): Record<string, string[]> {
	const byKind: Record<string, string[]> = { anthropic: [], openai: [], google: [] };
	for (const model of Object.keys(MODEL_PRICES)) {
		if (model.startsWith('claude-')) byKind.anthropic.push(model);
		else if (model.startsWith('gemini-')) byKind.google.push(model);
		else byKind.openai.push(model);
	}
	return byKind;
}

export const load: PageServerLoad = async () => {
	const { updatedAt: _updatedAt, id: _id, ...settings } = getTranslationSettings();
	return {
		backends: listBackends().map(redactBackend),
		settings,
		monthSpendUsd: subtitleTranslationJobService.monthSpendUsd(),
		knownModels: knownModels()
	};
};

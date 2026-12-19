import type { PageServerLoad } from './$types';
import { describeTranslationJobs } from '#lib/server/subtitles/translation/service/api.js';
import { subtitleTranslationJobService } from '#lib/server/subtitles/translation/service/jobs.js';

export const load: PageServerLoad = async () => {
	return {
		jobs: describeTranslationJobs(subtitleTranslationJobService.list({ limit: 200 }))
	};
};

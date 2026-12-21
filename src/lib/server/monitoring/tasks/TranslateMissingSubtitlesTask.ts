/**
 * Translate Missing Subtitles Task
 *
 * Queues an AI translation for the subtitles the providers could not find.
 * Does nothing unless automatic translation is on and a monthly budget is set
 * in Settings > Integrations > AI translation. It only queues: the translation worker does the work and
 * applies the spending caps.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';

const logger = createChildLogger({
	module: 'TranslateMissingSubtitlesTask',
	logDomain: 'monitoring'
});

export async function executeTranslateMissingSubtitlesTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	const { runAutoTranslation, anySubtitleProviderEnabled } =
		await import('#lib/server/subtitles/translation/service/auto.js');

	const result = await runAutoTranslation({
		providersEnabled: anySubtitleProviderEnabled,
		checkCancelled: () => ctx?.checkCancelled()
	});

	if (result.skipped === 'no_budget') {
		logger.info(
			'[TranslateMissingSubtitlesTask] Automatic translation is on but no monthly budget is set: nothing queued'
		);
	} else if (result.skipped) {
		logger.debug({ reason: result.skipped }, '[TranslateMissingSubtitlesTask] Nothing to do');
	} else {
		logger.info({ ...result }, '[TranslateMissingSubtitlesTask] Finished');
	}

	return {
		taskType: 'translateMissingSubtitles',
		itemsProcessed: result.candidates,
		itemsGrabbed: result.queued,
		errors: result.errors,
		executedAt
	};
}

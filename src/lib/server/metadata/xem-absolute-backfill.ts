/**
 * Fill episodes.absolute_episode_number of an anime series from TheXEM.
 *
 * Run on series refresh, after the episode rebuild: new episodes then get
 * their absolute number as soon as XEM lists them, and an import of
 * "Show - 1226 [Group].mkv" matches by number instead of needing the title in
 * the file name. See xem-absolute.ts for when a series qualifies.
 */

import { eq } from 'drizzle-orm';

import { db } from '#lib/server/db/index.js';
import { episodes, series } from '#lib/server/db/schema.js';
import { getXemTvdbMap } from '#lib/server/providers/xem.js';
import { orderingFromColumns } from './ordering/types.js';
import {
	planXemAbsoluteNumbers,
	xemOrderingCandidate,
	type XemAbsoluteSkipReason
} from './xem-absolute.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'XemAbsoluteBackfill', logDomain: 'system' });

export type XemAbsoluteBackfillResult =
	| { status: 'skipped'; reason: 'not-anime' | 'no-tvdb-id' | 'not-on-xem' | XemAbsoluteSkipReason }
	| { status: 'updated'; updated: number; mapped: number; unmapped: number }
	| { status: 'failed'; error: string };

/** Never throws: a XEM outage must not fail the refresh it runs in. */
export async function backfillXemAbsoluteNumbers(
	seriesId: string
): Promise<XemAbsoluteBackfillResult> {
	try {
		const [row] = await db
			.select({
				seriesType: series.seriesType,
				tvdbId: series.tvdbId,
				episodeOrdering: series.episodeOrdering,
				episodeGroupId: series.episodeGroupId
			})
			.from(series)
			.where(eq(series.id, seriesId));
		if (!row || row.seriesType !== 'anime') return { status: 'skipped', reason: 'not-anime' };
		if (!row.tvdbId) return { status: 'skipped', reason: 'no-tvdb-id' };

		// Checked before the request: XEM is only asked for series it can help.
		const ordering = orderingFromColumns(row.episodeOrdering, row.episodeGroupId);
		if (!xemOrderingCandidate(ordering.source)) {
			return { status: 'skipped', reason: 'ordering' };
		}

		const entries = await getXemTvdbMap(row.tvdbId);
		if (!entries) {
			logger.debug({ seriesId, tvdbId: row.tvdbId }, '[XemAbsolute] Show not on XEM');
			return { status: 'skipped', reason: 'not-on-xem' };
		}

		const libraryEpisodes = await db
			.select({
				id: episodes.id,
				seasonNumber: episodes.seasonNumber,
				episodeNumber: episodes.episodeNumber,
				absoluteEpisodeNumber: episodes.absoluteEpisodeNumber
			})
			.from(episodes)
			.where(eq(episodes.seriesId, seriesId));

		const plan = planXemAbsoluteNumbers(ordering.source, libraryEpisodes, entries);
		if (!plan.eligible) {
			logger.info(
				{ seriesId, tvdbId: row.tvdbId, ordering: ordering.source, reason: plan.reason },
				'[XemAbsolute] Absolute numbers left unchanged: library numbering is not TVDB aired order'
			);
			return { status: 'skipped', reason: plan.reason };
		}

		if (plan.updates.length > 0) {
			db.transaction((tx) => {
				for (const update of plan.updates) {
					tx.update(episodes)
						.set({ absoluteEpisodeNumber: update.absoluteEpisodeNumber })
						.where(eq(episodes.id, update.id))
						.run();
				}
			});
		}
		logger.info(
			{
				seriesId,
				tvdbId: row.tvdbId,
				updated: plan.updates.length,
				mapped: plan.mapped,
				unmapped: plan.unmapped
			},
			'[XemAbsolute] Absolute episode numbers synced from XEM'
		);
		return {
			status: 'updated',
			updated: plan.updates.length,
			mapped: plan.mapped,
			unmapped: plan.unmapped
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn({ seriesId, error: message }, '[XemAbsolute] Could not sync absolute numbers');
		return { status: 'failed', error: message };
	}
}

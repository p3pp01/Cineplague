/**
 * Import-time upgrade gate.
 *
 * A normal grab is judged against the library when it is grabbed: the
 * search either filled a gap or decided the release beats the file in place,
 * and the import then replaces by coverage (`replacement.ts`). Two kinds of
 * import never had that decision made against the files they now meet:
 *
 * - downloads enrolled from the Unmatched tab (`origin = 'unmatched_enroll'`):
 *   they come straight from the client, nobody compared them to anything;
 * - grabs that a file for the same episodes (or movie) overtook after the
 *   grab: a torrent left in the client after failed imports and re-linked
 *   days later, or a second grab that lost the race to a better one.
 *
 * For those, the import re-runs the same upgrade specification the searches
 * use, against the files it would meet: not an upgrade, the file is rejected;
 * an upgrade, the import goes ahead and replaces as usual. Every other import
 * keeps trusting its grab decision.
 */

import type {
	downloadQueue,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	scoringProfiles,
	series
} from '#lib/server/db/schema.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import {
	EpisodeUpgradeableSpecification,
	MovieUpgradeableSpecification
} from '#lib/server/monitoring/specifications/UpgradeableSpecification.js';
import type { ReleaseCandidate } from '#lib/server/monitoring/specifications/types.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'imports' as const });

type QueueRow = Pick<
	typeof downloadQueue.$inferSelect,
	'origin' | 'addedAt' | 'infoHash' | 'protocol'
>;

interface GateFile {
	id: string;
	relativePath: string;
	dateAdded?: string | null;
	infoHash?: string | null;
}

function isStrmPath(relativePath: string): boolean {
	return relativePath.toLowerCase().endsWith('.strm');
}

/**
 * The existing files this import has to be judged against at import time:
 * every one of them for an enrolled download, only those added after the
 * grab otherwise (the grab decision already saw the rest). Files from the
 * same release (a retry, or a pack's own earlier files) and .strm
 * placeholders never count: the former is the content-identity guard's
 * business, the latter always yield to a real file.
 */
export function filesNeedingImportDecision<T extends GateFile>(
	queueItem: QueueRow,
	files: T[]
): T[] {
	const releaseHash = queueItem.infoHash?.toLowerCase();
	const candidates = files.filter(
		(file) =>
			!isStrmPath(file.relativePath) &&
			!(releaseHash && file.infoHash && file.infoHash.toLowerCase() === releaseHash)
	);

	if (queueItem.origin === 'unmatched_enroll') return candidates;

	const grabbedAt = queueItem.addedAt ? Date.parse(queueItem.addedAt) : Number.NaN;
	if (Number.isNaN(grabbedAt)) return [];
	return candidates.filter((file) => {
		const added = file.dateAdded ? Date.parse(file.dateAdded) : Number.NaN;
		return !Number.isNaN(added) && added > grabbedAt;
	});
}

export type ImportUpgradeVerdict =
	| { accepted: true }
	| { accepted: false; reason: string; existingFileId: string; existingPath: string };

type ProfileRow = typeof scoringProfiles.$inferSelect;

/**
 * Same resolution as the upgrade searches: the item's profile, else the
 * default one. Null only when the database has no profile at all.
 */
async function resolveProfile(profileId: string | null | undefined): Promise<ProfileRow | null> {
	if (profileId) {
		const profile = await qualityFilter.getProfile(profileId);
		if (profile) return profile as unknown as ProfileRow;
	}
	try {
		return (await qualityFilter.getDefaultScoringProfile()) as unknown as ProfileRow;
	} catch {
		return null;
	}
}

function candidateProtocol(protocol: string | null | undefined): ReleaseCandidate['protocol'] {
	return protocol === 'torrent' || protocol === 'usenet' || protocol === 'streaming'
		? protocol
		: undefined;
}

function buildCandidate(
	queueItem: QueueRow,
	candidate: { title: string; sizeBytes?: number }
): ReleaseCandidate {
	return {
		title: candidate.title,
		score: 0,
		size: candidate.sizeBytes,
		protocol: candidateProtocol(queueItem.protocol)
	};
}

/**
 * Whether an incoming episode file beats every file it is judged against.
 * Without a profile to judge by the import goes ahead, as it always did.
 */
export async function evaluateEpisodeImportUpgrade(input: {
	queueItem: QueueRow;
	seriesRow: typeof series.$inferSelect;
	episodeRow: typeof episodes.$inferSelect;
	candidate: { title: string; sizeBytes?: number };
	existingFiles: Array<typeof episodeFiles.$inferSelect>;
}): Promise<ImportUpgradeVerdict> {
	if (input.existingFiles.length === 0) return { accepted: true };
	const profile = await resolveProfile(input.seriesRow.scoringProfileId);
	if (!profile) {
		logger.warn(
			{ seriesId: input.seriesRow.id },
			'No scoring profile to judge an import against existing files; importing'
		);
		return { accepted: true };
	}

	const spec = new EpisodeUpgradeableSpecification();
	const release = buildCandidate(input.queueItem, input.candidate);
	for (const existingFile of input.existingFiles) {
		const result = await spec.isSatisfied(
			{ series: input.seriesRow, episode: input.episodeRow, existingFile, profile },
			release
		);
		if (!result.accepted) {
			return {
				accepted: false,
				reason: result.reason ?? 'not an upgrade',
				existingFileId: existingFile.id,
				existingPath: existingFile.relativePath
			};
		}
	}
	return { accepted: true };
}

/** Movie counterpart of evaluateEpisodeImportUpgrade. */
export async function evaluateMovieImportUpgrade(input: {
	queueItem: QueueRow;
	movieRow: typeof movies.$inferSelect;
	candidate: { title: string; sizeBytes?: number };
	existingFiles: Array<typeof movieFiles.$inferSelect>;
}): Promise<ImportUpgradeVerdict> {
	if (input.existingFiles.length === 0) return { accepted: true };
	const profile = await resolveProfile(input.movieRow.scoringProfileId);
	if (!profile) {
		logger.warn(
			{ movieId: input.movieRow.id },
			'No scoring profile to judge an import against existing files; importing'
		);
		return { accepted: true };
	}

	const spec = new MovieUpgradeableSpecification();
	const release = buildCandidate(input.queueItem, input.candidate);
	for (const existingFile of input.existingFiles) {
		const result = await spec.isSatisfied(
			{ movie: input.movieRow, existingFile, profile },
			release
		);
		if (!result.accepted) {
			return {
				accepted: false,
				reason: result.reason ?? 'not an upgrade',
				existingFileId: existingFile.id,
				existingPath: existingFile.relativePath
			};
		}
	}
	return { accepted: true };
}

/** The message a rejected file carries into the queue row and history. */
export function notAnUpgradeMessage(verdict: { reason: string; existingPath: string }): string {
	const name = verdict.existingPath.split('/').pop() ?? verdict.existingPath;
	return `Not an upgrade over ${name} (${verdict.reason})`;
}

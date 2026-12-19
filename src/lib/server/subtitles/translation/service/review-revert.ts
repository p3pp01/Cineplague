/**
 * Undo the review of a finished translation: put back, in the saved file, the
 * lines as they were before the reviewer corrected them. Only lines that still
 * read as the reviewer left them are touched, so a file changed since (synced,
 * edited) keeps its other changes. The job's result records the undo.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { parseSubtitleDocument, recomposeDocument } from '../document.js';
import type { ReviewedUnit, TranslationReview } from '../pipeline.js';
import type { TranslatableFormat } from '../types.js';
import type { subtitleTranslationJobService } from './jobs.js';

const logger = createChildLogger({ module: 'SubtitleTranslation', logDomain: 'subtitles' });

/** Review data kept in a job's result, plus the undo record. */
export type StoredReview = TranslationReview & {
	revertedAt?: string | null;
	revertedLines?: number;
};

/**
 * Put the pre-review text back into a subtitle file's text. A unit is
 * reverted only when it still has the reviewer's text; the others count as
 * skipped.
 */
export function revertReviewText(
	text: string,
	format: TranslatableFormat,
	units: readonly ReviewedUnit[]
): { text: string; reverted: number; skipped: number } {
	const doc = parseSubtitleDocument(text, format);
	const byId = new Map(doc.units.map((u) => [u.id, u]));
	const texts = new Map<string, string>();
	let skipped = 0;
	for (const entry of units) {
		const unit = byId.get(entry.unitId);
		if (!unit || unit.rawText !== entry.after) {
			skipped++;
			continue;
		}
		texts.set(unit.id, entry.before);
	}
	if (!texts.size) return { text, reverted: 0, skipped };
	const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
	return { text: bom + recomposeDocument(doc, texts), reverted: texts.size, skipped };
}

export type RevertReviewResult =
	| { status: 'reverted'; reverted: number; skipped: number }
	| { status: 'not_found' }
	/** The job did not complete with review corrections, or they were already undone. */
	| { status: 'nothing_to_revert' }
	/** The subtitle the job wrote is gone or was replaced by another file. */
	| { status: 'subtitle_gone' }
	/** No line still reads as the reviewer left it. */
	| { status: 'unchanged'; skipped: number };

/** Seams for tests; the defaults are the real services. */
export interface RevertReviewDeps {
	jobs: Pick<typeof subtitleTranslationJobService, 'getJob' | 'setResult'>;
	loadSubtitle: (
		subtitleId: string
	) => Promise<{
		origin: string | null;
		providerSubtitleId: string | null;
		format: string;
		text: string;
	} | null>;
	write: (subtitleId: string, content: Buffer) => Promise<unknown>;
	now: () => Date;
}

/** The real services, loaded only when needed (tests pass their own). */
async function defaultDeps(): Promise<RevertReviewDeps> {
	const [
		{ db },
		{ subtitles },
		{ eq },
		{ readFile },
		{ getSubtitleDownloadService },
		{ resolveStoredSubtitlePath },
		{ subtitleTranslationJobService }
	] = await Promise.all([
		import('#lib/server/db/index.js'),
		import('#lib/server/db/schema.js'),
		import('drizzle-orm'),
		import('node:fs/promises'),
		import('../../services/SubtitleDownloadService.js'),
		import('../../subtitle-paths.js'),
		import('./jobs.js')
	]);
	return {
		jobs: subtitleTranslationJobService,
		loadSubtitle: async (subtitleId) => {
			const row = db.select().from(subtitles).where(eq(subtitles.id, subtitleId)).get();
			if (!row) return null;
			const path = await resolveStoredSubtitlePath(row);
			if (!path) return null;
			let text: string;
			try {
				text = await readFile(path, 'utf8');
			} catch {
				return null;
			}
			return {
				origin: row.origin ?? null,
				providerSubtitleId: row.providerSubtitleId ?? null,
				format: row.format,
				text
			};
		},
		write: (subtitleId, content) =>
			getSubtitleDownloadService().rewriteTranslated(subtitleId, content),
		now: () => new Date()
	};
}

export async function revertReview(
	jobId: string,
	overrides: Partial<RevertReviewDeps> = {}
): Promise<RevertReviewResult> {
	const complete = overrides.jobs && overrides.loadSubtitle && overrides.write && overrides.now;
	const deps: RevertReviewDeps = complete
		? (overrides as RevertReviewDeps)
		: { ...(await defaultDeps()), ...overrides };
	const job = deps.jobs.getJob(jobId);
	if (!job) return { status: 'not_found' };
	const result = (job.result ?? {}) as Record<string, unknown>;
	const review = result.review as StoredReview | null | undefined;
	if (
		job.status !== 'completed' ||
		!job.resultSubtitleId ||
		!review?.units?.length ||
		review.revertedAt
	) {
		return { status: 'nothing_to_revert' };
	}

	const subtitle = await deps.loadSubtitle(job.resultSubtitleId);
	if (
		!subtitle ||
		subtitle.origin !== 'ai_translation' ||
		subtitle.providerSubtitleId !== `job:${job.id}`
	) {
		return { status: 'subtitle_gone' };
	}

	const reverted = revertReviewText(
		subtitle.text,
		subtitle.format as TranslatableFormat,
		review.units
	);
	if (!reverted.reverted) return { status: 'unchanged', skipped: reverted.skipped };

	await deps.write(job.resultSubtitleId, Buffer.from(reverted.text, 'utf8'));
	deps.jobs.setResult(job.id, {
		...result,
		review: { ...review, revertedAt: deps.now().toISOString(), revertedLines: reverted.reverted }
	});
	logger.info(
		{
			jobId,
			subtitleId: job.resultSubtitleId,
			reverted: reverted.reverted,
			skipped: reverted.skipped
		},
		'[SubtitleTranslation] Review undone'
	);
	return { status: 'reverted', reverted: reverted.reverted, skipped: reverted.skipped };
}

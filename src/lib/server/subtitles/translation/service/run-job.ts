/**
 * Runs one claimed translation job, start to end:
 * source → title context → spending caps → pipeline (with the call cache and
 * the series' character sheet) → recheck → write → memory → job outcome.
 *
 * Every exit records the job's state; nothing here throws to the worker except
 * a bug.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { requirementKey, type SubtitleRequirement } from '#lib/shared/language-profile.js';
import {
	getSubtitleDownloadService,
	SubtitleTranslationSupersededError,
	type SaveTranslatedSubtitleInput
} from '../../services/SubtitleDownloadService.js';
import { getLanguageProfileService } from '../../services/LanguageProfileService.js';
import { getSubtitleSyncService } from '../../services/SubtitleSyncService.js';
import type { SubtitleDownloadResult, SubtitleStatus, SubtitleSyncResult } from '../../types.js';
import { estimateTranslation, knownCostUsd } from '../estimate.js';
import { translateDocument, type TranslateDocumentResult } from '../pipeline.js';
import type { BackendKind, TranslationBackend } from '../backends/types.js';
import { emptyUsage, type TranslatableFormat } from '../types.js';
import { createHash } from 'node:crypto';
import {
	activeBackends,
	backendFromRow,
	priceFor,
	reviewerEstimate,
	reviewerRow,
	type TranslationBackendRow
} from './backends-store.js';
import { withCallCache } from './cached-backend.js';
import {
	BUDGET_ATTENTION_PREFIX,
	NO_BUDGET_ATTENTION,
	subtitleTranslationJobService,
	type TranslationJob
} from './jobs.js';
import {
	loadCharacters,
	loadGlossary,
	loadNotes,
	loadPreviousSummaries,
	saveCharacters,
	saveEpisodeSummary,
	saveTerms
} from './memory.js';
import { getTranslationSettings, translationOptionsFor } from './settings.js';
import { loadJobSource, type LoadedTranslationSource } from './source.js';
import { loadTitleContext } from './title-context.js';
import { TranslationProgressRecorder } from './progress.js';
import { AI_TRANSLATION_MARKER } from '../marker.js';
import { withoutHearingImpairedNotes } from '../hearing-impaired.js';
import { onlyAiCovers, requirementCoverage, type RequirementCoverage } from './retranslate.js';
import {
	emptyTranslationProgress,
	type SourceSyncOutcome
} from '#lib/shared/subtitle-translation-progress.js';

const logger = createChildLogger({ module: 'SubtitleTranslation', logDomain: 'subtitles' });

export { AI_TRANSLATION_MARKER };

/** Seams for tests; the defaults are the real services. */
export interface RunTranslationJobDeps {
	jobs: typeof subtitleTranslationJobService;
	backends: () => TranslationBackendRow[];
	/** Backend reviewing the flagged batches, or null when the review is off. */
	reviewer: (settings: { reviewBackendId: string | null }) => TranslationBackendRow | null;
	createBackend: (row: TranslationBackendRow) => TranslationBackend;
	loadSource: (job: TranslationJob) => Promise<LoadedTranslationSource | null>;
	loadTitle: typeof loadTitleContext;
	subtitleStatus: (owner: { movieId?: string; episodeId?: string }) => Promise<SubtitleStatus>;
	save: (content: Buffer, input: SaveTranslatedSubtitleInput) => Promise<SubtitleDownloadResult>;
	translate: typeof translateDocument;
	coverage: (
		owner: { movieId?: string; episodeId?: string },
		requirement: SubtitleRequirement
	) => RequirementCoverage;
	deleteSubtitle: (subtitleId: string) => Promise<void>;
	/** Re-time a sidecar subtitle in place against its video (and record it). */
	syncSource: (subtitleId: string) => Promise<SubtitleSyncResult>;
	/** Tell open movie and series pages that the title's subtitles changed. */
	notifyLibrary: (scope: { scopeType: 'series' | 'movie'; scopeId: string }) => void;
}

function defaultDeps(): RunTranslationJobDeps {
	return {
		jobs: subtitleTranslationJobService,
		backends: activeBackends,
		reviewer: reviewerRow,
		createBackend: (row) => backendFromRow(row),
		loadSource: loadJobSource,
		loadTitle: loadTitleContext,
		subtitleStatus: (owner) =>
			owner.movieId
				? getLanguageProfileService().getMovieSubtitleStatus(owner.movieId)
				: getLanguageProfileService().getEpisodeSubtitleStatus(owner.episodeId!),
		save: (content, input) => getSubtitleDownloadService().saveTranslated(content, input),
		translate: translateDocument,
		coverage: requirementCoverage,
		deleteSubtitle: (subtitleId) => getSubtitleDownloadService().delete(subtitleId, false),
		syncSource: (subtitleId) => getSubtitleSyncService().syncSubtitle(subtitleId),
		notifyLibrary: (scope) =>
			scope.scopeType === 'movie'
				? libraryMediaEvents.emitMovieUpdated(scope.scopeId)
				: libraryMediaEvents.emitSeriesUpdated(scope.scopeId)
	};
}

export type TranslationJobOutcome =
	'completed' | 'superseded' | 'needs_attention' | 'retry_scheduled' | 'interrupted' | 'cancelled';

/** Abort reason of a shutdown: the job goes back to the queue without losing an attempt. */
export class TranslationShutdownError extends Error {
	constructor() {
		super('Stopped by a shutdown');
		this.name = 'TranslationShutdownError';
	}
}

function stoppedByShutdown(signal: AbortSignal | undefined): boolean {
	return Boolean(signal?.aborted && signal.reason instanceof TranslationShutdownError);
}

/** `tag|variant|accessibility` back into a requirement. */
export function parseRequirementKey(key: string): SubtitleRequirement | null {
	const [tag, variant, accessibility] = key.split('|');
	if (!tag || !variant || !accessibility) return null;
	return {
		tag,
		variant: variant as SubtitleRequirement['variant'],
		accessibility: accessibility as SubtitleRequirement['accessibility']
	};
}

/**
 * Add the AI marker to `[Script Info]` of an ASS/SSA file: a comment line
 * players ignore, so a rescan can tell the file is a translation even
 * without the database. SRT and VTT get nothing (a cue would be visible).
 */
export function addTranslationMarker(
	text: string,
	format: TranslatableFormat,
	info: { sourceLanguage: string; jobId: string; model: string }
): string {
	if (format !== 'ass' && format !== 'ssa') return text;
	const marker = `; ${AI_TRANSLATION_MARKER}: v1 source=${info.sourceLanguage} job=${info.jobId} model=${info.model}`;
	// A leading BOM sits before `[Script Info]` on the first line.
	const match = /^\ufeff?\[Script Info\][^\S\r\n]*(\r?\n)/im.exec(text);
	if (!match) return text;
	const at = match.index + match[0].length;
	return text.slice(0, at) + marker + match[1] + text.slice(at);
}

function stillMissing(status: SubtitleStatus, key: string): boolean {
	return status.missing.some((r) => requirementKey(r) === key);
}

/**
 * Whether the job still has work: its requirement is missing or, for a
 * retranslation, still met only by AI subtitles, the one to replace among them.
 */
async function stillToDo(
	job: TranslationJob,
	requirement: SubtitleRequirement,
	owner: { movieId?: string; episodeId?: string },
	deps: RunTranslationJobDeps
): Promise<boolean> {
	if (stillMissing(await deps.subtitleStatus(owner), job.requirementKey)) return true;
	if (!job.replaceSubtitleId) return false;
	const coverage = deps.coverage(owner, requirement);
	return onlyAiCovers(coverage) && coverage.aiSubtitleIds.includes(job.replaceSubtitleId);
}

/** How the source's timing was checked before translating; null when it was not. */
interface SourceSyncSummary {
	outcome: SourceSyncOutcome;
	offsetMs: number;
	reference?: SubtitleSyncResult['referenceSource'];
}

/**
 * Where a translated file waits when it could not be saved (disk full, a
 * name too long): with the job's cached calls, keyed by the exact source
 * text, so the retry only saves it instead of paying for it again.
 */
function keptOutputKey(text: string, format: string, job: TranslationJob): string {
	const hash = createHash('sha256')
		.update(`${format}\0${job.targetLanguage}\0${job.isHearingImpaired ? 1 : 0}\0${text}`)
		.digest('hex');
	return `output:${hash}`;
}

function packResult(result: TranslateDocumentResult): unknown {
	return { ...result, unitTranslations: [...result.unitTranslations] };
}

function unpackResult(value: unknown): TranslateDocumentResult | null {
	if (!value || typeof value !== 'object') return null;
	const r = value as Omit<TranslateDocumentResult, 'unitTranslations'> & {
		unitTranslations?: unknown;
	};
	if (!r.ok || typeof r.output !== 'string') return null;
	const entries = Array.isArray(r.unitTranslations)
		? (r.unitTranslations as [string, string][])
		: [];
	return { ...r, unitTranslations: new Map(entries) };
}

/** Notes for the hearing impaired removed from the source; null when none were. */
interface HearingImpairedSummary {
	changed: number;
	removed: number;
}

function summary(
	result: TranslateDocumentResult,
	sourceSync: SourceSyncSummary | null,
	hearingImpaired: HearingImpairedSummary | null
): Record<string, unknown> {
	return {
		sourceSync,
		hearingImpaired,
		review: result.review,
		stats: result.stats,
		servedBy: result.servedBy,
		durationMs: result.durationMs,
		characters: result.characters.length,
		learnedTerms: result.learnedTerms.length,
		episodeSummary: Boolean(result.episodeSummary),
		failedDialogue: result.failedDialogue.slice(0, 20),
		failure: result.failure ?? null
	};
}

export async function runTranslationJob(
	job: TranslationJob,
	options: { signal?: AbortSignal; deps?: Partial<RunTranslationJobDeps> } = {}
): Promise<TranslationJobOutcome> {
	const deps = { ...defaultDeps(), ...options.deps };
	const { jobs } = deps;
	const owner = job.movieId ? { movieId: job.movieId } : { episodeId: job.episodeId! };
	const spent = () => jobs.jobSpendUsd(job.id);

	const previousLog = job.progressDetail?.log ?? [];
	const recorder = new TranslationProgressRecorder(
		(detail) => jobs.setProgressDetail(job.id, detail),
		undefined,
		undefined,
		{
			...emptyTranslationProgress(new Date().toISOString()),
			// A retry keeps the earlier attempt's log, so its trouble stays visible.
			log: [...previousLog, { at: new Date().toISOString(), type: 'phase', phase: 'preparing' }]
		}
	);

	const requirement = parseRequirementKey(job.requirementKey);
	if (!requirement) {
		recorder.phase('finished');
		jobs.markNeedsAttention(job.id, `Unknown requirement: ${job.requirementKey}`);
		return 'needs_attention';
	}

	try {
		const [main, fallbackRow] = deps.backends();
		if (!main) {
			jobs.markNeedsAttention(job.id, 'No AI translation backend is enabled');
			return 'needs_attention';
		}

		if (!(await stillToDo(job, requirement, owner, deps))) {
			jobs.markSuperseded(
				job.id,
				job.replaceSubtitleId
					? 'The AI subtitle to replace is gone or another subtitle now covers the language'
					: 'The subtitle is no longer missing',
				spent()
			);
			return 'superseded';
		}

		let source = await deps.loadSource(job);
		if (!source) {
			jobs.markNeedsAttention(job.id, 'The source subtitle is gone');
			return 'needs_attention';
		}
		if (job.sourceHash && source.hash !== job.sourceHash) {
			jobs.markSuperseded(job.id, 'The source subtitle changed since the job was queued');
			return 'superseded';
		}

		// A subtitle file next to the video that was never synced to it may be
		// off (Azumanga's .en.srt ran 10.6 s late): sync it in place first, so
		// the translation and the file itself get the video's timing. When the
		// engine finds nothing clearly better, the file stays as it is and the
		// translation goes on with a note in the log.
		let sourceSync: SourceSyncSummary | null = null;
		const candidate = source.candidate;
		if (candidate.kind === 'sidecar' && !candidate.wasSynced && candidate.subtitleId) {
			recorder.phase('sync');
			let synced: SubtitleSyncResult;
			try {
				synced = await deps.syncSource(candidate.subtitleId);
			} catch (err) {
				synced = {
					success: false,
					offsetMs: 0,
					error: err instanceof Error ? err.message : String(err)
				};
			}
			const outcome: SourceSyncOutcome = !synced.success
				? 'failed'
				: synced.unchanged
					? 'unchanged'
					: 'synced';
			sourceSync = { outcome, offsetMs: synced.offsetMs, reference: synced.referenceSource };
			recorder.sourceSync({ ...sourceSync, error: synced.error });
			logger.info(
				{ jobId: job.id, subtitleId: candidate.subtitleId, ...sourceSync, error: synced.error },
				'Checked the source subtitle timing before translating'
			);
			if (outcome === 'synced') {
				const resynced = await deps.loadSource(job);
				if (!resynced) {
					jobs.markNeedsAttention(job.id, 'The source subtitle is gone');
					return 'needs_attention';
				}
				if (resynced.hash !== source.hash) {
					jobs.updateSourceHash(candidate.subtitleId, source.hash, resynced.hash);
				}
				source = resynced;
			}
		}

		const title = await deps.loadTitle(owner);
		if (!title) {
			jobs.markNeedsAttention(job.id, 'The movie or episode is gone');
			return 'needs_attention';
		}

		// A subtitle that is not HI gets no notes for the hearing impaired: a
		// source with them (flagged HI, or full of them) loses them first, and
		// a cue left empty is dropped.
		let sourceText = source.text;
		let hearingImpaired: HearingImpairedSummary | null = null;
		if (!job.isHearingImpaired) {
			const stripped = withoutHearingImpairedNotes(
				source.text,
				source.candidate.format,
				source.candidate.isHearingImpaired
			);
			if (stripped) {
				sourceText = stripped.text;
				hearingImpaired = { changed: stripped.changedCues, removed: stripped.removedCues };
				recorder.hearingImpaired(hearingImpaired);
			}
		}

		const scope = { ...title.scope, targetLanguage: job.targetLanguage };
		// Series memory (§ 8.2–8.3): the glossary terms found in this source.
		const glossary = loadGlossary(scope, sourceText);

		// The translation of an earlier attempt that failed only while saving.
		const outputKey = keptOutputKey(sourceText, source.candidate.format, job);
		const kept = unpackResult(jobs.getCachedCall(job.id, outputKey)?.output);
		let result: TranslateDocumentResult;
		if (kept) {
			result = kept;
			recorder.resumed();
		} else {
			const settings = getTranslationSettings();
			const translationOptions = translationOptionsFor(
				settings,
				source.candidate.language,
				job.targetLanguage
			);
			const mainPrice = priceFor(main);
			const reviewRow = deps.reviewer(settings);
			const estimate = estimateTranslation({
				text: sourceText,
				format: source.candidate.format,
				options: translationOptions,
				model: main.model,
				kind: main.kind as BackendKind,
				price: mainPrice,
				reviewer: reviewerEstimate(reviewRow)
			});
			jobs.setRunInfo(job.id, {
				backendId: main.id,
				model: main.model,
				estimatedCostUsd: estimate.costUsd
			});

			// Spending caps (§ 11.1). A manual job was confirmed by the user after
			// seeing the estimate, so only the monthly budget stops it. When one of
			// the two models has no price, the caps still check the part that has
			// one: a lower bound, so a job it stops would surely go over.
			const cost = knownCostUsd(estimate);
			const costPrefix = estimate.costUsd === null ? 'at least' : 'about';
			const alreadySpent = spent() ?? 0;
			const remaining = cost === null ? null : Math.max(0, cost - alreadySpent);
			if (
				job.trigger !== 'manual' &&
				settings.maxCostPerJobUsd !== null &&
				cost !== null &&
				cost > settings.maxCostPerJobUsd
			) {
				jobs.markNeedsAttention(
					job.id,
					`Estimated cost ${costPrefix} $${cost.toFixed(2)} is over the per-job cap of $${settings.maxCostPerJobUsd.toFixed(2)}`
				);
				return 'needs_attention';
			}
			// A scheduled job queued under a budget that was removed later.
			if (job.trigger !== 'manual' && settings.monthlyBudgetUsd === null) {
				jobs.markNeedsAttention(job.id, NO_BUDGET_ATTENTION);
				return 'needs_attention';
			}
			if (settings.monthlyBudgetUsd !== null && remaining !== null) {
				const month = jobs.monthSpendUsd();
				if (month + remaining > settings.monthlyBudgetUsd) {
					jobs.markNeedsAttention(
						job.id,
						`${BUDGET_ATTENTION_PREFIX} ($${settings.monthlyBudgetUsd.toFixed(2)}) would be exceeded: spent $${month.toFixed(2)}, this job ${costPrefix} $${remaining.toFixed(2)}`
					);
					return 'needs_attention';
				}
			}

			const backend = withCallCache(deps.createBackend(main), job.id, jobs, mainPrice);
			const fallback = fallbackRow
				? withCallCache(deps.createBackend(fallbackRow), job.id, jobs, priceFor(fallbackRow))
				: undefined;
			const prices = new Map<TranslationBackend, ReturnType<typeof priceFor>>([
				[backend, mainPrice]
			]);
			if (fallback && fallbackRow) prices.set(fallback, priceFor(fallbackRow));
			const reviewer = reviewRow
				? withCallCache(deps.createBackend(reviewRow), job.id, jobs, priceFor(reviewRow))
				: undefined;
			if (reviewer && reviewRow) prices.set(reviewer, priceFor(reviewRow));

			// The user's style notes and what happened in the previous episodes.
			const memory = {
				notes: loadNotes(scope),
				previousEpisodes: job.episodeId ? loadPreviousSummaries(scope, job.episodeId) : []
			};
			const controller = new AbortController();
			const abortFromOutside = () => controller.abort(options.signal?.reason);
			options.signal?.addEventListener('abort', abortFromOutside, { once: true });
			const checkCancel = () => {
				if (!controller.signal.aborted && jobs.isCancelRequested(job.id)) {
					controller.abort(new Error('Cancelled'));
				}
			};

			try {
				result = await deps.translate({
					text: sourceText,
					format: source.candidate.format,
					title: title.title,
					options: translationOptions,
					backend,
					fallback,
					reviewer,
					characters: loadCharacters(scope),
					glossary,
					memory,
					summarizeEpisode: Boolean(job.episodeId),
					priceOf: (b) => prices.get(b) ?? null,
					signal: controller.signal,
					onProgress: (done, total) => {
						jobs.setProgress(job.id, done, total, spent());
						recorder.batches(done, total);
						checkCancel();
					},
					onEvent: (event) => recorder.event(event)
				});
			} finally {
				options.signal?.removeEventListener('abort', abortFromOutside);
			}

			if (jobs.isCancelRequested(job.id)) {
				jobs.markCancelled(job.id);
				return 'cancelled';
			}
			if (stoppedByShutdown(options.signal)) {
				// Finished calls are cached: the next start resumes them.
				jobs.markInterrupted(job.id, spent());
				return 'interrupted';
			}
			if (controller.signal.aborted) {
				// Timeout: back to the queue later; finished calls are cached.
				const reason = controller.signal.reason;
				return jobs.markFailedAttempt(
					job.id,
					reason instanceof Error ? reason.message : 'Stopped',
					spent()
				);
			}
			if (result.ok && result.output !== null) {
				jobs.saveCachedCall(job.id, outputKey, 'output', packResult(result), emptyUsage(), 0);
			}
		}

		recorder.phase('saving');
		if (!result.ok || result.output === null) {
			jobs.markNeedsAttention(job.id, result.failure ?? 'Some dialogue could not be translated', {
				costUsd: spent(),
				result: summary(result, sourceSync, hearingImpaired)
			});
			return 'needs_attention';
		}

		// § 5.3: a real subtitle may have arrived while the job ran.
		if (!(await stillToDo(job, requirement, owner, deps))) {
			jobs.markSuperseded(job.id, 'A subtitle arrived while translating', spent());
			return 'superseded';
		}

		const content = addTranslationMarker(result.output, source.candidate.format, {
			sourceLanguage: source.candidate.language,
			jobId: job.id,
			model: main.model
		});
		let saved: SubtitleDownloadResult;
		try {
			saved = await deps.save(Buffer.from(content, 'utf8'), {
				...owner,
				movieFileId: job.movieFileId ?? source.candidate.movieFileId,
				language: job.targetLanguage,
				isForced: job.isForced,
				isHearingImpaired: job.isHearingImpaired,
				providerName: `AI translation (${main.name})`,
				jobId: job.id,
				sourceSubtitleId: source.candidate.kind === 'sidecar' ? source.candidate.subtitleId : null,
				sourceWasSynced: source.candidate.wasSynced,
				sourceSyncOffset: source.candidate.syncOffset
			});
		} catch (error) {
			if (error instanceof SubtitleTranslationSupersededError) {
				jobs.markSuperseded(job.id, error.message, spent());
				return 'superseded';
			}
			throw error;
		}

		// The new file usually takes the old one's place; when its name differs
		// (other HI flag), the old AI subtitle goes, so only one is left.
		if (
			job.replaceSubtitleId &&
			saved.subtitleId !== job.replaceSubtitleId &&
			saved.replacedSubtitleId !== job.replaceSubtitleId &&
			deps.coverage(owner, requirement).aiSubtitleIds.includes(job.replaceSubtitleId)
		) {
			try {
				await deps.deleteSubtitle(job.replaceSubtitleId);
			} catch (error) {
				logger.warn(
					{
						jobId: job.id,
						subtitleId: job.replaceSubtitleId,
						error: error instanceof Error ? error.message : String(error)
					},
					'[SubtitleTranslation] Could not remove the replaced AI subtitle'
				);
			}
		}

		try {
			saveCharacters(scope, result.characters);
			saveTerms(scope, result.learnedTerms, glossary);
			const { season, episode } = title.title;
			if (job.episodeId && result.episodeSummary && season != null && episode != null) {
				saveEpisodeSummary(scope, job.episodeId, result.episodeSummary, {
					season,
					episode,
					jobId: job.id
				});
			}
		} catch (error) {
			logger.warn(
				{ jobId: job.id, error: error instanceof Error ? error.message : String(error) },
				'[SubtitleTranslation] Could not save the series memory'
			);
		}

		// Pages open on the title show the new subtitle without a reload.
		try {
			deps.notifyLibrary(title.scope);
		} catch {
			// Only a display refresh: the subtitle is saved either way.
		}

		jobs.markCompleted(job.id, {
			resultSubtitleId: saved.subtitleId,
			costUsd: spent(),
			usage: result.usage,
			result: summary(result, sourceSync, hearingImpaired)
		});
		logger.info(
			{
				jobId: job.id,
				...owner,
				language: job.targetLanguage,
				model: main.model,
				costUsd: spent(),
				durationMs: result.durationMs
			},
			'[SubtitleTranslation] Translation saved'
		);
		return 'completed';
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (jobs.isCancelRequested(job.id)) {
			jobs.markCancelled(job.id);
			return 'cancelled';
		}
		// A shutdown can surface as the client's own abort error.
		if (stoppedByShutdown(options.signal)) {
			jobs.markInterrupted(job.id, spent());
			return 'interrupted';
		}
		logger.warn({ jobId: job.id, error: message }, '[SubtitleTranslation] Job failed');
		return jobs.markFailedAttempt(job.id, message, spent());
	} finally {
		recorder.phase('finished');
		recorder.flush();
	}
}

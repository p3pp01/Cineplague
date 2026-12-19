/**
 * Runs "Compare models" tests, one at a time (plan § 9.4):
 * 1. every model translates every test title (models side by side, titles in
 *    turn), nothing is written to the library;
 * 2. the judges score sampled lines blind, the candidates under shuffled
 *    letters;
 * 3. totals per model.
 *
 * Every call is metered into the test's cost, which counts in the monthly
 * budget; spending stops at the test's cap. A test cut by a restart is not
 * resumed: its partial results stay, marked failed.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import {
	comparisonModelLabel,
	type ComparisonJudgedLine,
	type ComparisonModel,
	type ComparisonProgress,
	type ComparisonResults,
	type ComparisonRun,
	type ComparisonTitle
} from '#lib/shared/subtitle-translation-compare.js';
import type { BackendRequest, BackendResult, TranslationBackend } from '../backends/types.js';
import { translateDocument, type TranslateDocumentResult } from '../pipeline.js';
import { costOf, type ModelPrice } from '../pricing.js';
import type { SubtitleDocument, TitleContext, TranslatableFormat } from '../types.js';
import { backendFromRow, getBackendRow } from '../service/backends-store.js';
import { getTranslationSettings, translationOptionsFor } from '../service/settings.js';
import { loadSourceById, type LoadedTranslationSource } from '../service/source.js';
import { loadTitleContext } from '../service/title-context.js';
import {
	JUDGE_BATCH_SIZE,
	JUDGE_SCHEMA,
	judgeBatchPrompt,
	judgeContext,
	judgeSystemPrompt,
	parseJudgeAnswer
} from './judge.js';
import {
	comparedUnits,
	dialogueChrF,
	parseClassified,
	pickJudgeLines,
	referenceFor,
	referenceLines,
	seededRandom,
	seedOf,
	shuffled,
	structureProblems,
	summarizeComparison,
	type ComparedUnit,
	type ReferenceLine
} from './scoring.js';
import { comparisonStore, type ComparisonRow, type ComparisonStore } from './store.js';

const logger = createChildLogger({ module: 'SubtitleComparison', logDomain: 'subtitles' });

const DEFAULT_POLL_MS = 10_000;
/** Models translating at the same time; each already sends a couple of batches at once. */
const PARALLEL_MODELS = 3;
const COMPARISON_TIMEOUT_MS = 3 * 60 * 60_000;

class StopComparison extends Error {
	constructor(
		message: string,
		readonly outcome: 'cancelled' | 'failed'
	) {
		super(message);
		this.name = 'StopComparison';
	}
}

/** A ready backend for a contestant or judge, with the price its calls are charged at. */
export interface ComparisonBackend {
	backend: TranslationBackend;
	price: ModelPrice | null;
}

export interface ComparisonRunnerDeps {
	store: ComparisonStore;
	backendFor: (model: ComparisonModel) => ComparisonBackend;
	loadSource: (subtitleId: string) => Promise<LoadedTranslationSource | null>;
	loadTitle: (owner: {
		movieId: string | null;
		episodeId: string | null;
	}) => Promise<TitleContext | null>;
	translate: typeof translateDocument;
}

function defaultBackendFor(model: ComparisonModel): ComparisonBackend {
	const row = getBackendRow(model.backendId);
	if (!row) throw new Error(`The backend of ${comparisonModelLabel(model)} no longer exists`);
	// The test's own effort wins, "API default" (null) included.
	const backend = backendFromRow(
		{ ...row, settings: row.settings ? { ...row.settings, effort: undefined } : null },
		{ model: model.model, effort: model.effort ?? undefined }
	);
	const price =
		model.model === row.model && row.settings?.prices
			? { ...row.settings.prices, checked: 'user' }
			: null;
	return { backend, price };
}

function defaultDeps(): ComparisonRunnerDeps {
	return {
		store: comparisonStore,
		backendFor: defaultBackendFor,
		loadSource: loadSourceById,
		loadTitle: async (owner) => (await loadTitleContext(owner))?.title ?? null,
		translate: translateDocument
	};
}

interface PreparedTitle {
	title: ComparisonTitle;
	text: string;
	format: TranslatableFormat;
	doc: SubtitleDocument;
	units: ComparedUnit[];
	reference: ReferenceLine[] | null;
	context: TitleContext;
}

async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++];
			await work(item);
		}
	});
	await Promise.all(workers);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function runStats(result: TranslateDocumentResult): ComparisonRun['stats'] {
	const s = result.stats;
	return {
		calls: s.calls,
		retries: s.retries,
		splits: s.splits,
		refusals: s.refusals,
		keptOriginal: s.keptOriginal,
		overLength: s.overLength,
		softAccepted: s.softAccepted
	};
}

/** Run one claimed test to the end. Never throws: every exit records the outcome. */
export async function runComparison(
	row: ComparisonRow,
	options: { signal?: AbortSignal; deps?: Partial<ComparisonRunnerDeps> } = {}
): Promise<'completed' | 'failed' | 'cancelled'> {
	const deps = { ...defaultDeps(), ...options.deps };
	const { store } = deps;
	const settings = row.settings;
	const controller = new AbortController();
	const stop = (reason: StopComparison) => {
		if (!controller.signal.aborted) controller.abort(reason);
	};
	const onOuterAbort = () =>
		stop(
			store.isCancelRequested(row.id)
				? new StopComparison('Cancelled', 'cancelled')
				: new StopComparison(errorMessage(options.signal?.reason ?? 'Stopped'), 'failed')
		);
	options.signal?.addEventListener('abort', onOuterAbort, { once: true });

	const progress: ComparisonProgress = {
		phase: 'translating',
		runsDone: 0,
		runsTotal: settings.contestants.length * settings.titles.length,
		judgeBatchesDone: 0,
		judgeBatchesTotal: 0,
		current: []
	};
	const saveProgress = () =>
		store.setProgress(row.id, { ...progress, current: [...progress.current] });
	saveProgress();

	const checkCancel = () => {
		if (store.isCancelRequested(row.id)) stop(new StopComparison('Cancelled', 'cancelled'));
		if (controller.signal.aborted) throw controller.signal.reason;
	};

	/** Charge every call to the test and stop at the cap. */
	const metered = (model: ComparisonModel, ready: ComparisonBackend, spent: { usd: number }) => {
		const inner = ready.backend;
		const wrapped: TranslationBackend = {
			config: inner.config,
			async complete(request: BackendRequest): Promise<BackendResult> {
				checkCancel();
				const result = await inner.complete({
					...request,
					signal: request.signal ?? controller.signal
				});
				const cost = costOf(model.model, result.usage, ready.price ?? undefined) ?? 0;
				spent.usd += cost;
				const total = store.addCost(row.id, cost);
				if (settings.capUsd !== null && total >= settings.capUsd) {
					stop(
						new StopComparison(
							`Stopped at the spending cap of $${settings.capUsd.toFixed(2)}`,
							'failed'
						)
					);
				}
				return result;
			}
		};
		return wrapped;
	};

	const runs: ComparisonRun[] = [];
	const lines: ComparisonJudgedLine[] = [];
	const judgeErrors: string[] = [];
	const results = (): ComparisonResults => ({
		runs,
		lines,
		judgeErrors,
		summary: summarizeComparison(
			settings.contestants.map((c) => c.key),
			settings.judges.map((j) => j.key),
			runs,
			lines
		)
	});
	const timeout = setTimeout(
		() => stop(new StopComparison('The test took too long', 'failed')),
		COMPARISON_TIMEOUT_MS
	);
	timeout.unref?.();

	try {
		// Titles: source, human reference, title context.
		const titles: PreparedTitle[] = [];
		for (const title of settings.titles) {
			const source = await deps.loadSource(title.sourceSubtitleId);
			if (!source)
				throw new StopComparison(`The source subtitle of ${title.label} is gone`, 'failed');
			const reference = title.referenceSubtitleId
				? await deps.loadSource(title.referenceSubtitleId)
				: null;
			const context = await deps.loadTitle({ movieId: title.movieId, episodeId: title.episodeId });
			if (!context)
				throw new StopComparison(`${title.label} is no longer in the library`, 'failed');
			const doc = parseClassified(source.text, source.candidate.format);
			titles.push({
				title,
				text: source.text,
				format: source.candidate.format,
				doc,
				units: comparedUnits(doc),
				reference: reference
					? referenceLines(parseClassified(reference.text, reference.candidate.format))
					: null,
				context
			});
		}

		// 1. Translations.
		const translationSettings = getTranslationSettings();
		const unitsByRun = new Map<string, Map<string, string | null>>();
		await pool(settings.contestants, PARALLEL_MODELS, async (contestant) => {
			for (const prepared of titles) {
				if (controller.signal.aborted) return;
				const label = `${comparisonModelLabel(contestant)} · ${prepared.title.label}`;
				progress.current.push(label);
				saveProgress();
				const run: ComparisonRun = {
					contestant: contestant.key,
					title: prepared.title.key,
					ok: false,
					failure: null,
					error: null,
					structure: [],
					chrF: null,
					costUsd: null,
					durationMs: 0,
					stats: null,
					outputId: null
				};
				const spent = { usd: 0 };
				const started = Date.now();
				try {
					const backend = metered(contestant, deps.backendFor(contestant), spent);
					const result = await deps.translate({
						text: prepared.text,
						format: prepared.format,
						title: prepared.context,
						options: translationOptionsFor(
							translationSettings,
							prepared.title.sourceLanguage,
							settings.targetLanguage
						),
						backend,
						signal: controller.signal
					});
					if (controller.signal.aborted) throw controller.signal.reason;
					const units = comparedUnits(prepared.doc, result.unitTranslations);
					unitsByRun.set(
						`${contestant.key}|${prepared.title.key}`,
						new Map(units.map((u) => [u.id, u.translation]))
					);
					Object.assign(run, {
						ok: result.ok,
						failure: result.failure ?? null,
						structure: structureProblems(prepared.doc, result.output),
						chrF: prepared.reference
							? Math.round(dialogueChrF(units, prepared.reference) * 10) / 10
							: null,
						stats: runStats(result),
						durationMs: result.durationMs,
						outputId: store.saveOutput({
							comparisonId: row.id,
							contestant: contestant.key,
							title: prepared.title.key,
							format: prepared.format,
							output: result.output,
							units
						})
					});
				} catch (error) {
					if (controller.signal.aborted) {
						run.error = errorMessage(controller.signal.reason);
					} else {
						run.error = errorMessage(error);
						logger.warn(
							{ comparisonId: row.id, contestant: contestant.model, error: run.error },
							'[SubtitleComparison] A test translation failed'
						);
					}
					run.durationMs = Date.now() - started;
				} finally {
					run.costUsd = Math.round(spent.usd * 1e6) / 1e6;
					runs.push(run);
					progress.runsDone++;
					progress.current = progress.current.filter((c) => c !== label);
					saveProgress();
				}
			}
		});
		if (controller.signal.aborted) throw controller.signal.reason;

		// 2. Judging.
		for (const prepared of titles) {
			const rand = seededRandom(seedOf(`${row.id}|${prepared.title.key}`));
			const picks = pickJudgeLines(
				prepared.units,
				{ dialogue: settings.dialogueLines, signs: settings.signLines },
				rand
			);
			for (const { unit, context } of picks) {
				const candidates = shuffled(settings.contestants, rand).map((c, i) => ({
					contestant: c.key,
					label: String.fromCharCode(65 + i),
					text: unitsByRun.get(`${c.key}|${prepared.title.key}`)?.get(unit.id) ?? null,
					scores: {}
				}));
				if (candidates.every((c) => c.text === null)) continue;
				lines.push({
					id: `${prepared.title.key}-${unit.id}`,
					title: prepared.title.key,
					role: unit.role,
					source: unit.source,
					context,
					reference: prepared.reference
						? referenceFor(
								prepared.reference,
								unit.startMs,
								unit.endMs,
								unit.role === 'dialogue'
							) || null
						: null,
					candidates
				});
			}
		}

		const chunks: Array<{ prepared: PreparedTitle; lines: ComparisonJudgedLine[] }> = [];
		for (const prepared of titles) {
			const own = lines.filter((l) => l.title === prepared.title.key);
			for (let i = 0; i < own.length; i += JUDGE_BATCH_SIZE) {
				chunks.push({ prepared, lines: own.slice(i, i + JUDGE_BATCH_SIZE) });
			}
		}
		progress.phase = 'judging';
		progress.judgeBatchesTotal = chunks.length * settings.judges.length;
		saveProgress();

		for (const judge of settings.judges) {
			let backend: TranslationBackend;
			try {
				backend = metered(judge, deps.backendFor(judge), { usd: 0 });
			} catch (error) {
				judgeErrors.push(`${comparisonModelLabel(judge)}: ${errorMessage(error)}`);
				progress.judgeBatchesDone += chunks.length;
				continue;
			}
			progress.current = [comparisonModelLabel(judge)];
			saveProgress();
			for (const chunk of chunks) {
				checkCancel();
				const source = chunk.prepared.title.sourceLanguage;
				try {
					const answer = await backend.complete({
						system: judgeSystemPrompt(source, settings.targetLanguage),
						context: judgeContext(chunk.prepared.context),
						prompt: judgeBatchPrompt(chunk.lines, source, settings.targetLanguage),
						schema: JUDGE_SCHEMA as unknown as Record<string, unknown>,
						signal: controller.signal
					});
					const scores = parseJudgeAnswer(answer.data);
					for (const line of chunk.lines) {
						const byLabel = scores.get(line.id);
						if (!byLabel) continue;
						for (const candidate of line.candidates) {
							const score = byLabel.get(candidate.label);
							if (score && candidate.text !== null) candidate.scores[judge.key] = score;
						}
					}
				} catch (error) {
					if (controller.signal.aborted) throw controller.signal.reason;
					judgeErrors.push(`${comparisonModelLabel(judge)}: ${errorMessage(error)}`);
				}
				progress.judgeBatchesDone++;
				saveProgress();
			}
		}

		progress.phase = 'finished';
		progress.current = [];
		store.finish(row.id, 'completed', { results: results(), progress });
		logger.info(
			{ comparisonId: row.id, judged: lines.length, judgeErrors: judgeErrors.length },
			'[SubtitleComparison] Test finished'
		);
		return 'completed';
	} catch (error) {
		const reason =
			error instanceof StopComparison
				? error
				: controller.signal.reason instanceof StopComparison
					? controller.signal.reason
					: new StopComparison(errorMessage(error), 'failed');
		progress.phase = 'finished';
		progress.current = [];
		store.finish(row.id, reason.outcome, {
			results: runs.length ? results() : null,
			error: reason.message,
			progress
		});
		logger.warn(
			{ comparisonId: row.id, outcome: reason.outcome, error: reason.message },
			'[SubtitleComparison] Test stopped'
		);
		return reason.outcome;
	} finally {
		clearTimeout(timeout);
		options.signal?.removeEventListener('abort', onOuterAbort);
	}
}

export class SubtitleComparisonRunner implements BackgroundService {
	readonly name = 'SubtitleComparisonRunner';
	private _status: ServiceStatus = 'pending';
	private _error?: Error;
	private running = false;
	private current: { id: string; controller: AbortController } | null = null;
	private wakeUp: (() => void) | null = null;
	private sleepTimer: ReturnType<typeof setTimeout> | null = null;
	private loopDone: Promise<void> | null = null;

	constructor(
		private readonly store: ComparisonStore = comparisonStore,
		private readonly run: (row: ComparisonRow, signal: AbortSignal) => Promise<unknown> = (
			row,
			signal
		) => runComparison(row, { signal }),
		private readonly pollMs = DEFAULT_POLL_MS
	) {}

	get status(): ServiceStatus {
		return this._status;
	}

	get error(): Error | undefined {
		return this._error;
	}

	start(): void {
		if (this.running) return;
		this._status = 'starting';
		try {
			const interrupted = this.store.recoverInterrupted();
			if (interrupted > 0) {
				logger.info({ interrupted }, '[SubtitleComparison] Marked interrupted tests as failed');
			}
		} catch (err) {
			logger.error({ err }, '[SubtitleComparison] Could not recover interrupted tests');
		}
		this.running = true;
		setImmediate(() => {
			this._status = 'ready';
			this.loopDone = this.loop().catch((err: unknown) => {
				this._error = err instanceof Error ? err : new Error(String(err));
				this._status = 'error';
				logger.error({ err: this._error }, '[SubtitleComparison] Loop failed');
			});
		});
	}

	async stop(): Promise<void> {
		this.running = false;
		this.current?.controller.abort(new Error('Stopped by a shutdown'));
		this.wake();
		await this.loopDone;
		this._status = 'pending';
	}

	cancel(id: string) {
		const result = this.store.requestCancel(id);
		if (result === 'cancel_requested' && this.current?.id === id) {
			this.current.controller.abort(new Error('Cancelled'));
		}
		return result;
	}

	wake(): void {
		const resolve = this.wakeUp;
		this.wakeUp = null;
		if (this.sleepTimer) {
			clearTimeout(this.sleepTimer);
			this.sleepTimer = null;
		}
		resolve?.();
	}

	/** Claim and run one queued test; false when none waits. Exposed for tests. */
	async runNext(): Promise<boolean> {
		const row = this.store.claimNext();
		if (!row) return false;
		const controller = new AbortController();
		this.current = { id: row.id, controller };
		try {
			await this.run(row, controller.signal);
		} catch (err) {
			logger.error({ comparisonId: row.id, err }, '[SubtitleComparison] Test crashed');
			try {
				this.store.finish(row.id, 'failed', { error: errorMessage(err) });
			} catch {
				// Marked failed at the next start.
			}
		} finally {
			this.current = null;
		}
		return true;
	}

	private async loop(): Promise<void> {
		while (this.running) {
			let ran = false;
			try {
				ran = await this.runNext();
			} catch (err) {
				logger.error({ err }, '[SubtitleComparison] Could not claim the next test; retrying');
			}
			if (!ran && this.running) await this.sleep(this.pollMs);
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.wakeUp = resolve;
			this.sleepTimer = setTimeout(() => this.wake(), ms);
			this.sleepTimer.unref?.();
		});
	}
}

let instance: SubtitleComparisonRunner | null = null;

export function getSubtitleComparisonRunner(): SubtitleComparisonRunner {
	instance ??= new SubtitleComparisonRunner();
	return instance;
}

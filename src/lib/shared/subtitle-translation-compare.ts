/**
 * "Compare models" (plan § 9.4): shapes stored in
 * subtitle_translation_comparisons and returned by
 * /api/subtitles/translation/compare. Shared by the server and the UI.
 */

import type {
	TranslationBackendKind,
	TranslationEffort,
	TranslationBackendView
} from '#lib/types/subtitle-translation.js';

export type ComparisonStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export const COMPARISON_LIMITS = {
	minContestants: 2,
	maxContestants: 6,
	minTitles: 1,
	maxTitles: 3,
	maxJudges: 2,
	defaultDialogueLines: 20,
	defaultSignLines: 6,
	maxDialogueLines: 60,
	maxSignLines: 20
} as const;

/** One test title: the source subtitle to translate and, when there is one, a human reference. */
export interface ComparisonTitle {
	key: string;
	movieId: string | null;
	episodeId: string | null;
	label: string;
	sourceSubtitleId: string;
	sourceLanguage: string;
	sourceFormat: string;
	/** Human subtitle in the target language; null means the judges work without a reference. */
	referenceSubtitleId: string | null;
}

/** A model taking part: a configured backend, with model and effort changed for this test only. */
export interface ComparisonModel {
	key: string;
	backendId: string;
	backendName: string;
	kind: TranslationBackendKind;
	model: string;
	effort: TranslationEffort | null;
}

export interface ComparisonSettings {
	targetLanguage: string;
	titles: ComparisonTitle[];
	contestants: ComparisonModel[];
	judges: ComparisonModel[];
	dialogueLines: number;
	signLines: number;
	/** Dates of the list prices used for the estimate and the costs. */
	pricesChecked: string[];
	/** Spending stops here (estimate with a margin, within the monthly budget). */
	capUsd: number | null;
}

export type ComparisonPhase = 'queued' | 'translating' | 'judging' | 'finished';

export interface ComparisonProgress {
	phase: ComparisonPhase;
	runsDone: number;
	runsTotal: number;
	judgeBatchesDone: number;
	judgeBatchesTotal: number;
	/** What is running now, e.g. "claude-haiku-5-5 · Frieren S1E3". */
	current: string[];
}

export interface ComparisonRunStats {
	calls: number;
	retries: number;
	splits: number;
	refusals: number;
	keptOriginal: number;
	overLength: number;
	softAccepted: number;
}

/** One contestant on one title. */
export interface ComparisonRun {
	contestant: string;
	title: string;
	ok: boolean;
	failure: string | null;
	error: string | null;
	/** Structure checks: empty when only the text of translated lines changed. */
	structure: string[];
	/** Dialogue chrF against the human reference, 0–100; null without a reference. */
	chrF: number | null;
	costUsd: number | null;
	durationMs: number;
	stats: ComparisonRunStats | null;
	/** Id of the stored output file, for the download link. */
	outputId: string | null;
}

export type JudgeError = 'none' | 'minor' | 'major';

export interface ComparisonScore {
	accuracy: number;
	fluency: number;
	error: JudgeError;
	note: string;
}

export interface ComparisonJudgedLine {
	id: string;
	title: string;
	role: string;
	source: string;
	context: string[];
	reference: string | null;
	candidates: Array<{
		contestant: string;
		/** Letter the judges saw; shuffled per line so position says nothing. */
		label: string;
		text: string | null;
		/** By judge key. */
		scores: Record<string, ComparisonScore>;
	}>;
}

export interface ComparisonJudgeSummary {
	judged: number;
	accuracy: number | null;
	fluency: number | null;
	majorPct: number | null;
}

export interface ComparisonContestantSummary {
	contestant: string;
	titles: number;
	ok: number;
	structureOk: number;
	chrF: number | null;
	costPerTitleUsd: number | null;
	costUsd: number | null;
	secondsPerTitle: number | null;
	judged: number;
	accuracy: number | null;
	fluency: number | null;
	majorPct: number | null;
	minorPct: number | null;
	byJudge: Record<string, ComparisonJudgeSummary>;
}

export interface ComparisonResults {
	runs: ComparisonRun[];
	summary: ComparisonContestantSummary[];
	lines: ComparisonJudgedLine[];
	/** Judge batches that failed; their lines have fewer scores. */
	judgeErrors: string[];
}

export interface ComparisonView {
	id: string;
	status: ComparisonStatus;
	settings: ComparisonSettings;
	progress: ComparisonProgress;
	results: ComparisonResults | null;
	estimatedCostUsd: number | null;
	costUsd: number;
	error: string | null;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
}

/** History entry: the view without the judged lines. */
export type ComparisonListItem = Omit<ComparisonView, 'results'> & {
	summary: ComparisonContestantSummary[];
};

/** A library title that can be a test title. */
export interface ComparisonTitleCandidate {
	movieId: string | null;
	episodeId: string | null;
	label: string;
	sourceSubtitleId: string;
	sourceLanguage: string;
	sourceFormat: string;
	referenceSubtitleId: string | null;
	referenceFormat: string | null;
}

export interface ComparisonModelInput {
	backendId: string;
	model?: string;
	effort?: TranslationEffort | null;
}

export interface ComparisonTitleInput {
	movieId?: string | null;
	episodeId?: string | null;
	sourceSubtitleId: string;
	referenceSubtitleId?: string | null;
}

export interface ComparisonInput {
	targetLanguage: string;
	titles: ComparisonTitleInput[];
	contestants: ComparisonModelInput[];
	judges: ComparisonModelInput[];
	dialogueLines?: number;
	signLines?: number;
}

export interface ComparisonEstimate {
	contestants: Array<{ key: string; label: string; costUsd: number | null }>;
	judges: Array<{ key: string; label: string; costUsd: number | null }>;
	totalUsd: number | null;
	/** Models without a known price: their cost is not in the total. */
	unknownPrices: string[];
	pricesChecked: string[];
	monthSpendUsd: number;
	monthlyBudgetUsd: number | null;
	/** True when the estimate would go over the monthly budget: the test cannot start. */
	overBudget: boolean;
	/** Titles without a human reference (judged without one). */
	titlesWithoutReference: string[];
}

export interface ComparisonSetup {
	backends: TranslationBackendView[];
	targetLanguage: string;
	targetLanguages: string[];
	suggestedTitles: ComparisonTitleCandidate[];
	suggestedJudges: ComparisonModelInput[];
	/** Models in the price list, by service, for the model field's suggestions. */
	knownModels: Partial<Record<TranslationBackendKind, string[]>>;
}

/** Human label of a contestant or judge: "Name · model (effort)". */
export function comparisonModelLabel(
	model: Pick<ComparisonModel, 'backendName' | 'model' | 'effort'>
): string {
	return `${model.backendName} · ${model.model}${model.effort ? ` (${model.effort})` : ''}`;
}

/**
 * Default judge model per service: the judges of the phase 0 measurement
 * (Opus 5.5 and GPT-6.2 Sol), plus Gemini 4 Carbon for Google.
 */
export const DEFAULT_JUDGE_MODELS: Partial<Record<TranslationBackendKind, string>> = {
	anthropic: 'claude-opus-5-5',
	openai: 'gpt-6.2-sol',
	google: 'gemini-4-carbon'
};

/**
 * Judges for a test: one per service, services not in the race first, at
 * most two. A backend with a key is needed; its model becomes the strong
 * model of its service.
 */
export function suggestJudges(
	backends: Array<Pick<TranslationBackendView, 'id' | 'kind' | 'apiKey' | 'model'>>,
	contestantKinds: TranslationBackendKind[]
): ComparisonModelInput[] {
	const byKind = new Map<TranslationBackendKind, (typeof backends)[number]>();
	for (const b of backends) {
		if (!b.apiKey || byKind.has(b.kind)) continue;
		byKind.set(b.kind, b);
	}
	const racing = new Set(contestantKinds);
	const kinds = [...byKind.keys()].sort((a, b) => Number(racing.has(a)) - Number(racing.has(b)));
	return kinds.slice(0, COMPARISON_LIMITS.maxJudges).map((kind) => {
		const backend = byKind.get(kind)!;
		return {
			backendId: backend.id,
			model: DEFAULT_JUDGE_MODELS[kind] ?? backend.model,
			effort: 'low'
		};
	});
}

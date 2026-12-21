/**
 * Client-safe mirrors of the /api/subtitles/translation payloads. Source of
 * truth: src/lib/server/subtitles/translation/service (keep in sync).
 */

import type { TranslationJobProgress } from '#lib/shared/subtitle-translation-progress.js';

export type {
	TranslationJobProgress,
	TranslationLogEntry,
	TranslationPhase
} from '#lib/shared/subtitle-translation-progress.js';

export type TranslationBackendKind = 'anthropic' | 'openai' | 'google' | 'openai_compatible';
export type TranslationEffort = 'minimal' | 'low' | 'medium' | 'high';

export interface TranslationModelPrice {
	input: number;
	cachedInput: number;
	cacheWrite: number;
	output: number;
}

export interface TranslationBackendView {
	id: string;
	name: string;
	kind: TranslationBackendKind;
	enabled: boolean;
	priority: number;
	baseUrl: string | null;
	/** '[REDACTED]' when a key is saved, null otherwise. */
	apiKey: string | null;
	model: string;
	settings: {
		effort?: TranslationEffort;
		requestsPerMinute?: number;
		prices?: TranslationModelPrice;
	} | null;
	/** Price per million tokens, or null when the model is unknown and has no override. */
	price: (TranslationModelPrice & { checked: string }) | null;
	createdAt: string;
	updatedAt: string;
}

export interface TranslationBackendInput {
	name: string;
	kind: TranslationBackendKind;
	enabled?: boolean;
	priority?: number;
	baseUrl?: string | null;
	apiKey?: string | null;
	model: string;
	settings?: TranslationBackendView['settings'];
}

export interface TranslationBackendTestResult {
	ok: boolean;
	message: string;
	sample?: string;
	durationMs: number;
}

export type TranslationHonorifics = 'as-source' | 'keep' | 'adapt';

export interface SubtitleTranslationSettings {
	autoEnabled: boolean;
	autoAfterFailedSearches: number;
	sourceLanguages: string[];
	translateSigns: boolean;
	translateSongs: boolean;
	honorifics: TranslationHonorifics;
	characterSheet: boolean;
	maxCostPerJobUsd: number | null;
	monthlyBudgetUsd: number | null;
	sceneGapMs: number;
	batchMin: number;
	batchMax: number;
	readingSpeedCps: number;
	maxLineChars: number;
	shortenLongLines: boolean;
	shortenThresholdPercent: number;
	/** Backend reviewing the flagged batches; null means no review. */
	reviewBackendId: string | null;
	updatedAt?: string;
}

export type TranslationJobStatus =
	'queued' | 'running' | 'completed' | 'superseded' | 'needs_attention' | 'failed' | 'cancelled';

export interface TranslationJobView {
	id: string;
	movieId: string | null;
	episodeId: string | null;
	requirementKey: string;
	targetLanguage: string;
	sourceLanguage: string;
	/** Set on a retranslation: the AI subtitle it replaces. */
	replaceSubtitleId: string | null;
	status: TranslationJobStatus;
	trigger: 'manual' | 'scheduled';
	attempt: number;
	maxAttempts: number;
	nextAttemptAt: string | null;
	cancelRequested: boolean;
	progressCurrent: number;
	progressTotal: number;
	model: string | null;
	estimatedCostUsd: number | null;
	costUsd: number | null;
	lastError: string | null;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	updatedAt: string;
	label: string;
	href: string | null;
	progressDetail: TranslationJobProgress | null;
	result: TranslationJobResultSummary | null;
}

/** What a finished attempt reports (the job's `result` column). */
export interface TranslationJobResultSummary {
	stats?: {
		units: number;
		groups: number;
		batches: number;
		calls: number;
		retries: number;
		splits: number;
		refusals: number;
		fallbackCalls: number;
		softAccepted: number;
		keptOriginal: number;
		overLength: number;
		/** Absent in jobs from before the shortening pass. */
		longLines?: number;
		shortened?: number;
		/** Absent in jobs from before the review pass. */
		reviewBatches?: number;
		reviewCorrections?: number;
	};
	servedBy?: string[];
	durationMs?: number;
	characters?: number;
	learnedTerms?: number;
	/** Ids of dialogue lines left untranslated (first 20). */
	failedDialogue?: string[];
	failure?: string | null;
	/** Sync of a sidecar source to its video before translating; absent when not needed. */
	sourceSync?: {
		outcome: 'synced' | 'unchanged' | 'failed';
		offsetMs: number;
		reference?: 'audio' | 'embedded' | 'subtitle';
	} | null;
	/** Notes for the hearing impaired removed from the source; null or absent when none were. */
	hearingImpaired?: { changed: number; removed: number } | null;
	/** Review of the flagged batches; null or absent when no reviewer was set. */
	review?: TranslationReviewSummary | null;
}

export type TranslationReviewCategory =
	'accuracy' | 'fluency' | 'terminology' | 'register' | 'length';

export interface TranslationReviewSummary {
	model: string;
	batches: number;
	lines: number;
	reasons: { repaired: number; glossary: number };
	conflicts: Array<{ source: string; expected: string; proposed: string }>;
	failed: number;
	corrections: Array<{
		unitIds: string[];
		source: string;
		before: string;
		after: string;
		category: TranslationReviewCategory;
		note: string;
	}>;
	/** Set once the review was undone in the file. */
	revertedAt?: string | null;
	revertedLines?: number;
}

/** What to translate: one movie, one episode, a season or a whole series. */
export type TranslationScope = (
	| { movieId: string; requirementKey?: string; sourceSubtitleId?: string }
	| { episodeId: string; requirementKey?: string; sourceSubtitleId?: string }
	| { seriesId: string; seasonNumber?: number; requirementKey?: string }
) & {
	/** Also translate again what only an AI translation covers, replacing it. */
	retranslate?: boolean;
};

export type TranslationSkipReason =
	| 'no_backend'
	| 'not_allowed'
	| 'forced'
	| 'no_source'
	/** Only image subtitles (PGS, VobSub) inside the video: they need OCR. */
	| 'image_only'
	| 'source_unreadable'
	| 'already_active'
	/** Covered only by an AI translation: the dialog offers to retranslate it. */
	| 'ai_translated';

export interface TranslationSourceView {
	/** `sidecar`: a subtitle file; `embedded`: a text track inside the video. */
	kind: 'sidecar' | 'embedded';
	/** The subtitle id, or `embedded:<stream index>` for a track inside the video. */
	subtitleId: string;
	streamIndex: number | null;
	/** Title of a track inside the video, e.g. "Full Subs (Tomo/Mabby)". */
	trackTitle: string | null;
	isDefault: boolean;
	language: string;
	format: string;
	isForced: boolean;
	isHearingImpaired: boolean;
	wasSynced: boolean;
	matchScore: number | null;
}

export interface TranslationPlanItemView {
	movieId?: string;
	episodeId?: string;
	requirement: { tag: string; variant: string; accessibility: string };
	requirementKey: string;
	source: TranslationSourceView | null;
	alternatives: TranslationSourceView[];
	estimate: { units: number; groups: number; characters: number; costUsd: number | null } | null;
	skip?: TranslationSkipReason;
	activeJobId?: string;
	/** The AI subtitle a retranslation replaces. */
	replaceSubtitleId?: string;
}

/** The estimated total split by model; a null part has no known price. */
export interface TranslationCostBreakdown {
	translationUsd: number | null;
	/** Null also when there is no reviewer: see `hasReviewer`. */
	reviewUsd: number | null;
	hasReviewer: boolean;
}

export interface TranslationEstimateResponse {
	items: TranslationPlanItemView[];
	translatable: number;
	/** Translator plus reviewer; null when either has no known price. */
	estimatedCostUsd: number | null;
	costBreakdown: TranslationCostBreakdown;
	sourceLanguages: Record<string, number>;
}

export interface TranslationQueueResponse {
	queued: string[];
	alreadyQueued: string[];
	skipped: Array<{
		movieId?: string;
		episodeId?: string;
		requirementKey: string;
		reason: TranslationSkipReason;
	}>;
	estimatedCostUsd: number | null;
}

/** Series or film translation memory (§ 8.2): what the memory page shows. */
export type TranslationMemoryKind = 'character' | 'term' | 'note' | 'summary';

export interface TranslationMemoryEntry {
	id: string;
	kind: TranslationMemoryKind;
	/** Character name, source term, the episode id of a summary, or a note's key. */
	source: string;
	/** Term rendering, note text or summary text; null for characters. */
	target: string | null;
	data: Record<string, unknown>;
	/** model | user */
	origin: string;
	/** A locked entry is never changed by the model. */
	locked: boolean;
	occurrences: number;
	updatedAt: string;
}

export interface TranslationMemoryResponse {
	scopeType: 'series' | 'movie';
	scopeId: string;
	title: string;
	languages: string[];
	language: string | null;
	entries: TranslationMemoryEntry[];
	episodes: Array<{ id: string; season: number; episode: number; title: string | null }>;
}

export type TranslationMemoryEdit =
	| {
			kind: 'character';
			name: string;
			gender: 'female' | 'male' | 'group' | 'unknown';
			aliases: string[];
			note: string;
	  }
	| {
			kind: 'term';
			source: string;
			target: string;
			termKind: 'name' | 'place' | 'term' | 'other';
			note: string;
	  }
	| { kind: 'note'; text: string }
	| { kind: 'summary'; episodeId: string; text: string };

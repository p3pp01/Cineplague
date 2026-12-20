import type {
	SubtitleTranslationSettings,
	TranslationBackendInput,
	TranslationBackendTestResult,
	TranslationBackendView,
	TranslationEstimateResponse,
	TranslationJobStatus,
	TranslationJobView,
	TranslationMemoryEdit,
	TranslationMemoryEntry,
	TranslationMemoryResponse,
	TranslationQueueResponse,
	TranslationScope
} from '#lib/types/subtitle-translation.js';
import type {
	ComparisonEstimate,
	ComparisonInput,
	ComparisonListItem,
	ComparisonSetup,
	ComparisonTitleCandidate,
	ComparisonView
} from '#lib/shared/subtitle-translation-compare.js';
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './client.js';

const BASE = '/api/subtitles/translation';

export function listTranslationBackends() {
	return apiGet<{ backends: TranslationBackendView[] }>(`${BASE}/backends`);
}

export function createTranslationBackend(input: TranslationBackendInput) {
	return apiPost<{ backend: TranslationBackendView }>(`${BASE}/backends`, input);
}

export function updateTranslationBackend(id: string, input: Partial<TranslationBackendInput>) {
	return apiPut<{ backend: TranslationBackendView }>(
		`${BASE}/backends/${encodeURIComponent(id)}`,
		input
	);
}

export function deleteTranslationBackend(id: string) {
	return apiDelete(`${BASE}/backends/${encodeURIComponent(id)}`);
}

export function testTranslationBackend(id: string) {
	return apiPost<{ result: TranslationBackendTestResult }>(
		`${BASE}/backends/${encodeURIComponent(id)}/test`
	);
}

export function getSubtitleTranslationSettings() {
	return apiGet<{ settings: SubtitleTranslationSettings; monthSpendUsd: number }>(
		`${BASE}/settings`
	);
}

export function updateSubtitleTranslationSettings(patch: Partial<SubtitleTranslationSettings>) {
	return apiPut<{ settings: SubtitleTranslationSettings }>(`${BASE}/settings`, patch);
}

export function estimateSubtitleTranslation(scope: TranslationScope) {
	return apiPost<TranslationEstimateResponse>(`${BASE}/estimate`, scope);
}

export function queueSubtitleTranslation(scope: TranslationScope) {
	return apiPost<TranslationQueueResponse>(`${BASE}/jobs`, scope);
}

export function listSubtitleTranslationJobs(statuses?: TranslationJobStatus[], limit = 200) {
	return apiGet<{ jobs: TranslationJobView[] }>(`${BASE}/jobs`, {
		...(statuses?.length ? { status: statuses.join(',') } : {}),
		limit: String(limit)
	});
}

export function cancelSubtitleTranslationJob(id: string) {
	return apiPost<{ result: string }>(`${BASE}/jobs/${encodeURIComponent(id)}/cancel`);
}

export function retrySubtitleTranslationJob(id: string) {
	return apiPost<{ result: string }>(`${BASE}/jobs/${encodeURIComponent(id)}/retry`);
}

/** Put back, in the saved subtitle, the lines as they were before the review. */
export function revertSubtitleTranslationReview(id: string) {
	return apiPost<{ reverted: number; skipped: number }>(
		`${BASE}/jobs/${encodeURIComponent(id)}/revert-review`
	);
}

// --- Compare models ------------------------------------------------------

const COMPARE = `${BASE}/compare`;

export function getComparisonSetup(target?: string) {
	return apiGet<{ setup: ComparisonSetup }>(`${COMPARE}/setup`, target ? { target } : undefined);
}

export function searchComparisonTitles(target: string, query: string) {
	return apiGet<{ candidates: ComparisonTitleCandidate[] }>(`${COMPARE}/candidates`, {
		target,
		...(query.trim() ? { q: query.trim() } : {})
	});
}

export function estimateComparison(input: ComparisonInput) {
	return apiPost<{ estimate: ComparisonEstimate }>(`${COMPARE}/estimate`, input);
}

export function startComparison(input: ComparisonInput) {
	return apiPost<{ comparison: ComparisonView }>(COMPARE, input);
}

export function listComparisons(limit = 50) {
	return apiGet<{ comparisons: ComparisonListItem[] }>(COMPARE, { limit: String(limit) });
}

export function getComparison(id: string) {
	return apiGet<{ comparison: ComparisonView }>(`${COMPARE}/${encodeURIComponent(id)}`);
}

export function deleteComparison(id: string) {
	return apiDelete(`${COMPARE}/${encodeURIComponent(id)}`);
}

export function cancelComparison(id: string) {
	return apiPost<{ result: string }>(`${COMPARE}/${encodeURIComponent(id)}/cancel`);
}

export function useComparisonModelAsDefault(id: string, contestant: string) {
	return apiPost<{ backend: TranslationBackendView }>(
		`${COMPARE}/${encodeURIComponent(id)}/use-default`,
		{ contestant }
	);
}

export function comparisonOutputUrl(id: string, outputId: string): string {
	return `${COMPARE}/${encodeURIComponent(id)}/outputs/${encodeURIComponent(outputId)}`;
}

function memoryUrl(scopeType: 'series' | 'movie', scopeId: string): string {
	return `${BASE}/memory/${scopeType}/${encodeURIComponent(scopeId)}`;
}

export function getTranslationMemory(
	scopeType: 'series' | 'movie',
	scopeId: string,
	language?: string
) {
	return apiGet<TranslationMemoryResponse>(
		memoryUrl(scopeType, scopeId),
		language ? { language } : undefined
	);
}

export function saveTranslationMemoryEntry(
	scopeType: 'series' | 'movie',
	scopeId: string,
	language: string,
	entry: TranslationMemoryEdit,
	id?: string
) {
	return apiPost<{ entry: TranslationMemoryEntry }>(memoryUrl(scopeType, scopeId), {
		language,
		entry,
		...(id ? { id } : {})
	});
}

export function lockTranslationMemoryEntry(
	scopeType: 'series' | 'movie',
	scopeId: string,
	id: string,
	locked: boolean
) {
	return apiPatch(memoryUrl(scopeType, scopeId), { id, locked });
}

export function deleteTranslationMemoryEntry(
	scopeType: 'series' | 'movie',
	scopeId: string,
	id: string
) {
	return apiDelete(`${memoryUrl(scopeType, scopeId)}?id=${encodeURIComponent(id)}`);
}

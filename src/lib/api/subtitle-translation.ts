import type {
	SubtitleTranslationSettings,
	TranslationBackendInput,
	TranslationBackendTestResult,
	TranslationBackendView,
	TranslationEstimateResponse,
	TranslationJobStatus,
	TranslationJobView,
	TranslationQueueResponse,
	TranslationScope
} from '#lib/types/subtitle-translation.js';
import { apiDelete, apiGet, apiPost, apiPut } from './client.js';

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

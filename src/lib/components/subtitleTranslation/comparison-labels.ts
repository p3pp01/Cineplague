import * as m from '#lib/paraglide/messages.js';
import type {
	ComparisonPhase,
	ComparisonStatus
} from '#lib/shared/subtitle-translation-compare.js';

export function comparisonStatusLabel(status: ComparisonStatus): string {
	switch (status) {
		case 'queued':
			return m.settings_subtitleTranslation_statusQueued();
		case 'running':
			return m.settings_subtitleTranslation_statusRunning();
		case 'completed':
			return m.settings_subtitleTranslation_statusCompleted();
		case 'failed':
			return m.settings_subtitleTranslation_statusFailed();
		case 'cancelled':
			return m.settings_subtitleTranslation_statusCancelled();
	}
}

export const COMPARISON_STATUS_CLASS: Record<ComparisonStatus, string> = {
	queued: 'badge-ghost',
	running: 'badge-info',
	completed: 'badge-success',
	failed: 'badge-error',
	cancelled: 'badge-warning'
};

export function comparisonPhaseLabel(phase: ComparisonPhase): string {
	switch (phase) {
		case 'queued':
			return m.settings_subtitleTranslation_compare_phaseQueued();
		case 'translating':
			return m.settings_subtitleTranslation_compare_phaseTranslating();
		case 'judging':
			return m.settings_subtitleTranslation_compare_phaseJudging();
		case 'finished':
			return m.settings_subtitleTranslation_compare_phaseFinished();
	}
}

/** "$0.084" below a dollar, "$1.20" above; a dash when unknown. */
export function formatUsd(value: number | null | undefined): string {
	if (value === null || value === undefined) return '—';
	return `$${value.toFixed(value < 1 ? 3 : 2)}`;
}

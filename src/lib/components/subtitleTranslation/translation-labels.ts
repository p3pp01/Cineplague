import * as m from '#lib/paraglide/messages.js';
import type { TranslationPhase } from '#lib/types/subtitle-translation.js';

const PHASE_LABELS: Record<TranslationPhase, () => string> = {
	preparing: m.activity_translations_phasePreparing,
	sync: m.activity_translations_phaseSync,
	characters: m.activity_translations_phaseCharacters,
	dialogue: m.activity_translations_phaseDialogue,
	shorten: m.activity_translations_phaseShorten,
	signs: m.activity_translations_phaseSigns,
	review: m.activity_translations_phaseReview,
	summary: m.activity_translations_phaseSummary,
	saving: m.activity_translations_phaseSaving,
	finished: m.activity_translations_phaseFinished
};

/** Label of a translation job phase, as shown in Activity > Translations. */
export function translationPhaseLabel(phase: TranslationPhase): string {
	return PHASE_LABELS[phase]();
}

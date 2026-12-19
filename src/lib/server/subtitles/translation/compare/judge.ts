/**
 * The blind judge of "Compare models" (plan § 9.4): each judged line goes to
 * the judge with the source, a little context, the human reference when there
 * is one, and the candidates under shuffled letters.
 */

import type { ComparisonScore, JudgeError } from '#lib/shared/subtitle-translation-compare.js';
import { languageName } from '../prompt.js';

export const JUDGE_BATCH_SIZE = 8;

export const JUDGE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['lines'],
	properties: {
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['lineId', 'scores'],
				properties: {
					lineId: { type: 'string' },
					scores: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['label', 'accuracy', 'fluency', 'error', 'note'],
							properties: {
								label: { type: 'string' },
								accuracy: { type: 'integer', enum: [1, 2, 3, 4, 5] },
								fluency: { type: 'integer', enum: [1, 2, 3, 4, 5] },
								error: { type: 'string', enum: ['none', 'minor', 'major'] },
								note: { type: 'string' }
							}
						}
					}
				}
			}
		}
	}
} as const;

/** System prompt for a language pair; the wording of the phase 0 judge, generalized. */
export function judgeSystemPrompt(sourceLanguage: string, targetLanguage: string): string {
	const source = languageName(sourceLanguage);
	const target = languageName(targetLanguage);
	return `You review ${target} subtitle translations of ${source} subtitles.

For each line you get the ${source} source, a few preceding ${source} lines for context, a human ${target} translation for reference when one exists, and several candidate translations labelled with letters. The human reference may come from a different release and can legitimately differ in wording or even timing; use it as a hint about meaning, not as the only right answer. When there is no reference, judge from the source alone.

Score every candidate independently:
- accuracy 1-5: meaning, tone, who speaks to whom, gender and number agreement, names. 5 = fully faithful.
- fluency 1-5: natural, idiomatic ${target} a professional subtitler would write; correct grammar and spelling. 5 = native quality.
- error: "major" for a wrong meaning, wrong gender/person, ${source} left untranslated, omitted content, or text that is not ${target}; "minor" for awkward but understandable wording or small slips; otherwise "none".
- note: empty unless error is not "none"; then at most 12 words saying what is wrong.

Short on-screen signs and song lyrics are judged the same way; for songs, sense and singability matter more than literal wording.
Return one entry per line id with one score per candidate label.`;
}

export interface JudgePromptLine {
	id: string;
	role: string;
	source: string;
	context: string[];
	reference: string | null;
	candidates: Array<{ label: string; text: string | null }>;
}

/** The per-batch prompt: one block per line, candidates in letter order. */
export function judgeBatchPrompt(
	lines: JudgePromptLine[],
	sourceLanguage: string,
	targetLanguage: string
): string {
	const source = languageName(sourceLanguage);
	const target = languageName(targetLanguage);
	const blocks = lines.map(
		(l) =>
			`Line ${l.id} (${l.role})\n` +
			(l.context.length ? `Context: ${l.context.join(' | ')}\n` : '') +
			`${source}: ${l.source}\n` +
			`Human ${target}: ${l.reference ?? '(no reference)'}\n` +
			[...l.candidates]
				.sort((a, b) => a.label.localeCompare(b.label))
				.map((c) => `${c.label}: ${c.text ?? '(no translation)'}`)
				.join('\n')
	);
	return `${blocks.join('\n\n')}\n\nScore all ${lines.length} lines: ${lines.map((l) => l.id).join(', ')}.`;
}

/** Title context for the judge: name and synopsis help with names and tone. */
export function judgeContext(title: {
	title: string;
	originalTitle?: string | null;
	overview?: string | null;
}): string {
	const original =
		title.originalTitle && title.originalTitle !== title.title ? ` (${title.originalTitle})` : '';
	return `Title: ${title.title}${original}.\n${title.overview ?? ''}`.trim();
}

const ERRORS = new Set<JudgeError>(['none', 'minor', 'major']);

function clampScore(value: unknown): number | null {
	const n = typeof value === 'number' ? Math.round(value) : Number.NaN;
	return Number.isFinite(n) && n >= 1 && n <= 5 ? n : null;
}

/**
 * Scores from a judge answer, by line id and label. Malformed entries are
 * dropped rather than guessed.
 */
export function parseJudgeAnswer(data: unknown): Map<string, Map<string, ComparisonScore>> {
	const out = new Map<string, Map<string, ComparisonScore>>();
	const lines = (data as { lines?: unknown } | null)?.lines;
	if (!Array.isArray(lines)) return out;
	for (const line of lines) {
		if (!line || typeof line !== 'object') continue;
		const { lineId, scores } = line as { lineId?: unknown; scores?: unknown };
		if (typeof lineId !== 'string' || !Array.isArray(scores)) continue;
		const byLabel = out.get(lineId) ?? new Map<string, ComparisonScore>();
		for (const s of scores) {
			if (!s || typeof s !== 'object') continue;
			const { label, accuracy, fluency, error, note } = s as Record<string, unknown>;
			const acc = clampScore(accuracy);
			const flu = clampScore(fluency);
			if (typeof label !== 'string' || acc === null || flu === null) continue;
			byLabel.set(label, {
				accuracy: acc,
				fluency: flu,
				error: ERRORS.has(error as JudgeError) ? (error as JudgeError) : 'none',
				note: typeof note === 'string' ? note.slice(0, 200) : ''
			});
		}
		out.set(lineId, byLabel);
	}
	return out;
}

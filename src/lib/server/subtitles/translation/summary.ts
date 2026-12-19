/**
 * Episode summary: written once the episode is translated, from the scene
 * summaries the batches returned, and given to the next two episodes of the
 * series so names, running jokes and relationships stay consistent (§ 8.3,
 * decision D14). One short call, a fraction of a cent.
 */

import type { BackendResult, TranslationBackend } from './backends/types.js';
import type { TitleContext } from './types.js';

export const SUMMARY_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['summary'],
	properties: { summary: { type: 'string' } }
} as const;

export const SUMMARY_SYSTEM_PROMPT = `You write the "previously on" note of a TV episode for the subtitle translator of the following episodes. From the scene notes of the episode, write 5 to 8 sentences in English: what happens, who is involved (with their names as written in the notes), how relationships change, and any running joke, nickname or term likely to come back. Plain facts only: no opinions, no comments about the notes themselves.`;

/** Longest summary kept, in characters. */
const MAX_SUMMARY_CHARS = 1500;

export function buildSummaryPrompt(title: TitleContext, sceneSummaries: string[]): string {
	const about = [`Series: ${title.title}`];
	if (title.season != null && title.episode != null) {
		about.push(
			`Episode: S${String(title.season).padStart(2, '0')}E${String(title.episode).padStart(2, '0')}${
				title.episodeTitle ? ` · ${title.episodeTitle}` : ''
			}`
		);
	}
	const notes = sceneSummaries.map((s, i) => `${i + 1}. ${s.trim()}`).join('\n');
	return `${about.join('\n')}\n\nScene notes, in order (each one covers the scene so far):\n${notes}\n\nReturn the summary.`;
}

export function parseSummary(data: unknown): string {
	const value = (data as { summary?: unknown } | null)?.summary;
	return typeof value === 'string'
		? value.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS)
		: '';
}

export async function summarizeEpisode(
	backend: TranslationBackend,
	title: TitleContext,
	sceneSummaries: string[],
	signal?: AbortSignal
): Promise<{ summary: string; result: BackendResult }> {
	const result = await backend.complete({
		system: SUMMARY_SYSTEM_PROMPT,
		context: `Work: ${title.title}`,
		prompt: buildSummaryPrompt(title, sceneSummaries),
		schema: SUMMARY_SCHEMA as unknown as Record<string, unknown>,
		signal
	});
	return { summary: result.refusal ? '' : parseSummary(result.data), result };
}

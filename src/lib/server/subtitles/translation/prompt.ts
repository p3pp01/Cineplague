/**
 * Messages sent to the model.
 *
 * Laid out for prompt caching, most stable first:
 *   1. `system`: frozen instructions, identical for every job;
 *   2. `context`: title context and the glossary known when the job starts,
 *      identical for every batch of a job;
 *   3. `prompt`: what changes per batch (story so far, terms learned in this
 *      episode, read-only neighbours, the items, retry feedback).
 */

import { formatCharacters } from './characters.js';
import type {
	CharacterEntry,
	GlossaryEntry,
	TitleContext,
	TranslationBatch,
	TranslationOptions
} from './types.js';

export function languageName(code: string): string {
	try {
		return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
	} catch {
		return code;
	}
}

/** Reading-speed settings for dialogue. */
export interface LineLimits {
	/** Characters per second. */
	readingSpeedCps: number;
	/** Characters per line; an item has at most two lines. */
	maxLineChars: number;
}

export const DEFAULT_LINE_LIMITS: LineLimits = { readingSpeedCps: 17, maxLineChars: 42 };

/** Reading-speed budget for a dialogue cue (default 17 chars/second, at most 2 lines of 42). */
export function maxCharsFor(durationMs: number, limits: LineLimits = DEFAULT_LINE_LIMITS): number {
	const most = limits.maxLineChars * 2;
	return Math.max(
		Math.min(16, most),
		Math.min(most, Math.round((limits.readingSpeedCps * durationMs) / 1000))
	);
}

export const RESPONSE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['translations', 'newTerms', 'sceneSummary'],
	properties: {
		translations: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'text'],
				properties: { id: { type: 'string' }, text: { type: 'string' } }
			}
		},
		newTerms: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['source', 'target', 'kind', 'note'],
				properties: {
					source: { type: 'string' },
					target: { type: 'string' },
					kind: { type: 'string', enum: ['name', 'place', 'term', 'other'] },
					note: { type: 'string' }
				}
			}
		},
		sceneSummary: { type: 'string' }
	}
} as const;

export interface ModelResponse {
	translations: Array<{ id: string; text: string }>;
	newTerms: GlossaryEntry[];
	sceneSummary: string;
}

export function buildSystemPrompt(): string {
	return `You are a professional audiovisual translator who adapts subtitles (anime, films and TV series). You receive subtitle items as JSON and return their translation as JSON.

Hard rules (a violation makes the answer unusable):
1. Return exactly one translation for every item id, with the same id. Never merge two items into one, never split one item into two, never skip an item, never add ids. When a sentence runs across several items, translate it so that each item carries its own part of the sentence, in the same order, even if the target language would naturally reorder it.
2. Placeholders look like ⟦1⟧, ⟦2⟧. They stand for formatting (italics, colour, line breaks). Keep every placeholder of an item exactly once in that item's translation, around the words that correspond to the original ones. Never invent placeholders.
3. Write only in the target language. Never leave an item in the source language unless it is a name, a sound, an interjection or a word that is the same in both languages.
4. Lines given as context (previous lines, following lines) are read-only: never translate them in the output.

How to translate:
- Write natural, idiomatic subtitles as a native professional adaptor would, not a word-for-word rendering. Keep meaning, tone, humour, register and characterisation. Translate faithfully, including crude, violent or sexual language when the source has it: this is subtitling of fiction and must not be softened or censored.
- Keep each item short enough to be read: "maxChars" is the reading-speed budget of that item. Stay within it when you can; condense rather than drop meaning.
- Italian specifics (when the target is Italian): choose "tu" or "Lei" from the relationship between the characters and keep the choice consistent; make adjectives and past participles agree with the gender of the speaker and of the person addressed. An item's "speaker", when present, says who says the line; the character sheet gives each character's gender: use them. Otherwise infer it from names, earlier lines and the story; when the gender is truly unknown, prefer a phrasing that does not need agreement. Use "..." for trailing speech.
- Personal names stay as they are. Follow the glossary for names and terms. The title overview and episode summary are background only: when they spell a name or place differently from the subtitle text, keep the subtitle's version. Report names, nicknames, places and recurring terms you meet for the first time in "newTerms" (target = how you rendered it; note = gender of a character if clear, or a short explanation), so later items stay consistent.
- On-screen signs (role "sign"): translate concisely, as typeset text; keep ALL CAPS when the source uses it.
- Song lyrics (role "song"): translate the meaning in fluent, lyrical language; rhyme is not required.
- Hearing-impaired notes such as [DOOR SLAMS] or (laughs): translate them, lowercase, keeping the brackets.
- Dashes at the start of a line mark different speakers: keep them.

Also return "sceneSummary": 2–4 sentences in English summarising what happened in this scene so far (who is present, what they want, relationships), to give context to the next batch.`;
}

function honorificsRule(policy: TranslationOptions['honorifics']): string {
	switch (policy) {
		case 'keep':
			return 'Keep Japanese honorifics (-san, -chan, -kun, -senpai, -sensei…) wherever they apply.';
		case 'adapt':
			return 'Do not use Japanese honorifics: drop them or render them with natural equivalents.';
		default:
			return 'Japanese honorifics (-san, -chan, -kun, senpai, sensei…): keep them exactly when the source keeps them, and do not add any the source does not have.';
	}
}

/** Series memory that goes into a job's context besides the glossary. */
export interface ContextMemory {
	/** The user's style notes for the series or film. */
	notes?: string[];
	/** Summaries of the previous episodes, oldest first. */
	previousEpisodes?: Array<{ label: string; summary: string }>;
}

export function buildContextPrompt(
	title: TitleContext,
	options: TranslationOptions,
	glossary: GlossaryEntry[],
	characters: CharacterEntry[] = [],
	memory: ContextMemory = {}
): string {
	const parts: string[] = [];
	parts.push(
		`Translate from ${languageName(options.sourceLanguage)} into ${languageName(options.targetLanguage)}.`
	);
	parts.push(honorificsRule(options.honorifics));
	const t: string[] = [`Title: ${title.title}`];
	if (title.originalTitle && title.originalTitle !== title.title)
		t.push(`Original title: ${title.originalTitle}`);
	if (title.year) t.push(`Year: ${title.year}`);
	if (title.genres?.length) t.push(`Genres: ${title.genres.join(', ')}`);
	if (title.overview) t.push(`Synopsis: ${title.overview}`);
	if (title.season != null && title.episode != null) {
		t.push(
			`Episode: S${String(title.season).padStart(2, '0')}E${String(title.episode).padStart(2, '0')}`
		);
	}
	if (title.episodeTitle) t.push(`Episode title: ${title.episodeTitle}`);
	if (title.episodeOverview) t.push(`Episode synopsis: ${title.episodeOverview}`);
	if (title.characters?.length) t.push(`Known characters: ${title.characters.join(', ')}`);
	parts.push(`About the work:\n${t.join('\n')}`);
	if (memory.previousEpisodes?.length) {
		parts.push(
			`Previous episodes (background for continuity, do not translate):\n${memory.previousEpisodes
				.map((e) => `- ${e.label}: ${e.summary}`)
				.join('\n')}`
		);
	}
	if (memory.notes?.length) {
		parts.push(
			`Style notes from the viewer (follow them):\n${memory.notes.map((n) => `- ${n}`).join('\n')}`
		);
	}
	if (characters.length) {
		parts.push(
			`Character sheet (name: grammatical gender — note). Use it for agreement and register:\n${formatCharacters(characters)}`
		);
	}
	if (glossary.length) {
		parts.push(
			`Glossary (follow it):\n${glossary
				.map((g) => `- ${g.source} → ${g.target} (${g.kind}${g.note ? `; ${g.note}` : ''})`)
				.join('\n')}`
		);
	}
	return parts.join('\n\n');
}

export interface BatchPromptInput {
	batch: TranslationBatch;
	targetLanguage: string;
	storySoFar: string;
	learnedTerms: GlossaryEntry[];
	previous: Array<{ source: string; target: string }>;
	following: string[];
	/** Nearby dialogue for each sign group id, to disambiguate short signs. */
	signHints?: Map<string, string>;
	/** Problems found in a previous answer to this batch. */
	feedback?: string[];
	/** Reading-speed settings for the "maxChars" of dialogue items. */
	limits?: LineLimits;
}

export function buildBatchPrompt(input: BatchPromptInput): string {
	const { batch } = input;
	const parts: string[] = [];
	if (input.storySoFar) parts.push(`Story so far: ${input.storySoFar}`);
	if (input.learnedTerms.length) {
		parts.push(
			`Terms established earlier in this episode (follow them):\n${input.learnedTerms
				.map((g) => `- ${g.source} → ${g.target} (${g.kind}${g.note ? `; ${g.note}` : ''})`)
				.join('\n')}`
		);
	}
	if (input.previous.length) {
		parts.push(
			`Previous lines (context, already translated, read-only):\n${input.previous
				.map((p) => `${p.source}\n→ ${p.target}`)
				.join('\n')}`
		);
	}

	const items = batch.groups.map((g) => {
		const item: Record<string, unknown> = { id: g.id, role: g.role, text: g.encoded.text };
		if (g.speaker) item.speaker = g.speaker;
		if (g.role === 'dialogue') item.maxChars = maxCharsFor(g.endMs - g.startMs, input.limits);
		const hint = input.signHints?.get(g.id);
		if (hint) item.nearbyDialogue = hint;
		return item;
	});
	const kindLabel =
		batch.kind === 'dialogue'
			? 'dialogue lines'
			: batch.kind === 'sign'
				? 'on-screen signs'
				: 'song lyrics';
	parts.push(`Items to translate (${kindLabel}):\n${JSON.stringify(items, null, 0)}`);

	if (input.following.length) {
		parts.push(
			`Following lines (context, read-only, do not translate):\n${input.following.join('\n')}`
		);
	}
	if (input.feedback?.length) {
		parts.push(
			`Your previous answer to this request had these problems; fix them:\n${input.feedback
				.map((f) => `- ${f}`)
				.join('\n')}`
		);
	}
	const ids = batch.groups.map((g) => g.id);
	parts.push(
		`Return ${ids.length} translations into ${languageName(input.targetLanguage)}, one for each id: ${ids.join(', ')}.`
	);
	return parts.join('\n\n');
}

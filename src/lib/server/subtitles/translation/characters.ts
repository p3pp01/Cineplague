/**
 * Character sheet: who the characters are and their grammatical gender.
 *
 * Gender agreement was the most common serious error in the phase 0
 * comparison (a female character addressed in the masculine, and so on).
 * English rarely marks gender, Italian marks it on adjectives and past
 * participles, so before the batches one cheap call reads the whole dialogue
 * (with speaker names when the file has them) and the cast list, and returns
 * the sheet. The sheet then goes into every batch's context and is kept per
 * series, so later episodes start from it and the user can correct it.
 */

import type { TranslationBackend } from './backends/types.js';
import type { CharacterEntry, CharacterGender, TitleContext, TranslationGroup } from './types.js';

/** Dialogue text sent to the character pass, at most. */
const MAX_DIALOGUE_CHARS = 30_000;

const GENDERS: readonly CharacterGender[] = ['female', 'male', 'group', 'unknown'];

export const CHARACTER_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['characters'],
	properties: {
		characters: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['name', 'gender', 'aliases', 'note'],
				properties: {
					name: { type: 'string' },
					gender: { type: 'string', enum: [...GENDERS] },
					aliases: { type: 'array', items: { type: 'string' } },
					note: { type: 'string' }
				}
			}
		}
	}
} as const;

export const CHARACTER_SYSTEM_PROMPT = `You prepare a character sheet for the subtitle translator of a film or TV episode. The translator works into a language with grammatical gender, so for every character it must know whether adjectives and past participles referring to them are feminine or masculine.

From the dialogue (lines may start with the speaker's name in brackets), the cast list and what you know about the work, list the characters who speak or are spoken to or about:
- name: the name as written in the subtitles;
- gender: "female" or "male" for the grammatical gender to use; "group" for groups (a class, a club); "unknown" only when nothing in the text or the work tells you. Anthropomorphic characters, animals and creatures get the gender the story uses (a doe is female);
- aliases: nicknames, shortened names, titles used for the same character (e.g. "Onee-chan", "Koshitan");
- note: at most 15 words: role and relationships, and anything that affects register (whom they address formally, who is older or a teacher).

Characters already listed as known are correct: repeat them unchanged, and only add new ones or aliases. Do not invent characters who do not appear. Return at most 40 characters, the most important first.`;

function formatDialogue(groups: TranslationGroup[]): string {
	const lines = groups
		.filter((g) => g.role === 'dialogue')
		.map((g) => (g.speaker ? `[${g.speaker}] ${g.encoded.plain}` : g.encoded.plain));
	const total = lines.reduce((n, l) => n + l.length + 1, 0);
	if (total <= MAX_DIALOGUE_CHARS) return lines.join('\n');
	// Too long (films): keep evenly spaced lines so the whole story is covered.
	const keepEvery = Math.ceil(total / MAX_DIALOGUE_CHARS);
	return lines.filter((_, i) => i % keepEvery === 0).join('\n');
}

export function formatCharacters(characters: CharacterEntry[]): string {
	return characters
		.map((c) => {
			const aka = c.aliases.length ? ` (also: ${c.aliases.join(', ')})` : '';
			const note = c.note ? ` — ${c.note}` : '';
			return `- ${c.name}${aka}: ${c.gender}${note}`;
		})
		.join('\n');
}

export function buildCharacterPrompt(
	title: TitleContext,
	groups: TranslationGroup[],
	known: CharacterEntry[]
): string {
	const parts: string[] = [];
	const about = [`Title: ${title.title}`];
	if (title.originalTitle && title.originalTitle !== title.title)
		about.push(`Original title: ${title.originalTitle}`);
	if (title.overview) about.push(`Synopsis: ${title.overview}`);
	if (title.episodeOverview) about.push(`Episode synopsis: ${title.episodeOverview}`);
	parts.push(about.join('\n'));
	if (title.characters?.length)
		parts.push(`Cast (character names): ${title.characters.join(', ')}`);
	if (known.length)
		parts.push(`Known characters (correct, keep them):\n${formatCharacters(known)}`);
	parts.push(`Dialogue:\n${formatDialogue(groups)}`);
	parts.push('Return the character sheet.');
	return parts.join('\n\n');
}

function clean(value: unknown, max: number): string {
	return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** Validate the model's answer; drops malformed entries. */
export function parseCharacters(data: unknown): CharacterEntry[] {
	const list = (data as { characters?: unknown })?.characters;
	if (!Array.isArray(list)) return [];
	const out: CharacterEntry[] = [];
	for (const item of list.slice(0, 60)) {
		const name = clean((item as { name?: unknown })?.name, 60);
		if (!name) continue;
		const g = (item as { gender?: unknown }).gender;
		const aliases = (item as { aliases?: unknown }).aliases;
		out.push({
			name,
			gender: GENDERS.includes(g as CharacterGender) ? (g as CharacterGender) : 'unknown',
			aliases: Array.isArray(aliases)
				? aliases
						.map((a) => clean(a, 60))
						.filter((a) => a && a !== name)
						.slice(0, 8)
				: [],
			note: clean((item as { note?: unknown }).note, 160)
		});
	}
	return out;
}

const key = (name: string) => name.trim().toLowerCase();

/**
 * Merge a new sheet into the known one. Known entries win (locked ones are
 * never touched); a known entry with gender "unknown" takes the new gender;
 * aliases are unioned; new characters are appended.
 */
export function mergeCharacters(
	known: CharacterEntry[],
	found: CharacterEntry[]
): CharacterEntry[] {
	const merged = known.map((c) => ({ ...c, aliases: [...c.aliases] }));
	const index = new Map<string, CharacterEntry>();
	for (const c of merged) {
		index.set(key(c.name), c);
		for (const a of c.aliases) if (!index.has(key(a))) index.set(key(a), c);
	}
	for (const f of found) {
		const existing =
			index.get(key(f.name)) ?? f.aliases.map((a) => index.get(key(a))).find(Boolean);
		if (!existing) {
			const entry = { ...f, aliases: [...f.aliases] };
			merged.push(entry);
			index.set(key(entry.name), entry);
			for (const a of entry.aliases) if (!index.has(key(a))) index.set(key(a), entry);
			continue;
		}
		if (existing.locked) continue;
		if (existing.gender === 'unknown' && f.gender !== 'unknown') existing.gender = f.gender;
		if (!existing.note && f.note) existing.note = f.note;
		for (const a of [f.name, ...f.aliases]) {
			if (key(a) === key(existing.name) || existing.aliases.some((x) => key(x) === key(a)))
				continue;
			existing.aliases.push(a);
			if (!index.has(key(a))) index.set(key(a), existing);
		}
	}
	return merged;
}

/**
 * Run the character pass. Returns the merged sheet and the raw call result
 * (for usage accounting); on any failure returns the known sheet unchanged.
 */
export async function buildCharacterSheet(
	backend: TranslationBackend,
	title: TitleContext,
	groups: TranslationGroup[],
	known: CharacterEntry[],
	signal?: AbortSignal
) {
	const result = await backend.complete({
		system: CHARACTER_SYSTEM_PROMPT,
		context: `Work: ${title.title}`,
		prompt: buildCharacterPrompt(title, groups, known),
		schema: CHARACTER_SCHEMA as unknown as Record<string, unknown>,
		signal
	});
	const found = result.refusal ? [] : parseCharacters(result.data);
	return { characters: mergeCharacters(known, found), result };
}

/**
 * Translation memory per series or movie and target language:
 * - `character`: the character sheet (gender, aliases, note);
 * - `term`: the glossary (names, places, recurring terms) the model reports;
 * - `note`: style notes the user writes, sent with every job;
 * - `summary`: one summary per episode, passed to the next two episodes.
 *
 * Entries the user edited are locked and the model never changes them.
 */

import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import { episodes, translationMemory } from '#lib/server/db/schema.js';
import type { CharacterEntry, CharacterGender, GlossaryEntry } from '../types.js';

export type MemoryScope = {
	scopeType: 'series' | 'movie';
	scopeId: string;
	targetLanguage: string;
};

type CharacterData = {
	gender: CharacterGender;
	aliases: string[];
	note: string;
};

function scopeWhere(scope: MemoryScope, kind: string) {
	return and(
		eq(translationMemory.scopeType, scope.scopeType),
		eq(translationMemory.scopeId, scope.scopeId),
		eq(translationMemory.targetLanguage, scope.targetLanguage),
		eq(translationMemory.kind, kind)
	);
}

export function loadCharacters(scope: MemoryScope): CharacterEntry[] {
	const rows = db
		.select()
		.from(translationMemory)
		.where(scopeWhere(scope, 'character'))
		.all()
		// Most frequent first: the main cast leads the sheet.
		.sort((a, b) => b.occurrences - a.occurrences || a.source.localeCompare(b.source));
	return rows.map((row) => {
		const data = (row.data ?? {}) as Partial<CharacterData>;
		return {
			name: row.source,
			gender: data.gender ?? 'unknown',
			aliases: Array.isArray(data.aliases) ? data.aliases : [],
			note: data.note ?? '',
			locked: row.locked
		};
	});
}

/**
 * Save the sheet of a finished job. Locked rows are left as they are;
 * existing rows are updated and counted; new characters are added.
 */
export function saveCharacters(scope: MemoryScope, characters: CharacterEntry[]): void {
	const timestamp = new Date().toISOString();
	db.transaction((tx) => {
		for (const c of characters) {
			const data: CharacterData = { gender: c.gender, aliases: c.aliases, note: c.note };
			const existing = tx
				.select()
				.from(translationMemory)
				.where(and(scopeWhere(scope, 'character'), eq(translationMemory.source, c.name)))
				.get();
			if (existing) {
				if (existing.locked) continue;
				tx.update(translationMemory)
					.set({ data, occurrences: existing.occurrences + 1, updatedAt: timestamp })
					.where(eq(translationMemory.id, existing.id))
					.run();
				continue;
			}
			tx.insert(translationMemory)
				.values({
					...scope,
					kind: 'character',
					source: c.name,
					data,
					origin: 'model',
					updatedAt: timestamp
				})
				.run();
		}
	});
}

/** User edit: set a character and lock it (or remove it). */
export function upsertCharacterByUser(
	scope: MemoryScope,
	character: Omit<CharacterEntry, 'locked'>
): void {
	const timestamp = new Date().toISOString();
	const data: CharacterData = {
		gender: character.gender,
		aliases: character.aliases,
		note: character.note
	};
	db.insert(translationMemory)
		.values({
			...scope,
			kind: 'character',
			source: character.name,
			data,
			origin: 'user',
			locked: true,
			updatedAt: timestamp
		})
		.onConflictDoUpdate({
			target: [
				translationMemory.scopeType,
				translationMemory.scopeId,
				translationMemory.targetLanguage,
				translationMemory.kind,
				translationMemory.source
			],
			set: { data, origin: 'user', locked: true, updatedAt: timestamp }
		})
		.run();
}

export function deleteCharacter(scope: MemoryScope, name: string): void {
	db.delete(translationMemory)
		.where(and(scopeWhere(scope, 'character'), eq(translationMemory.source, name)))
		.run();
}

// ---------------------------------------------------------------------------
// Glossary
// ---------------------------------------------------------------------------

/** Most glossary entries sent with one job (§ 8.2, D13). */
export const GLOSSARY_LIMIT = 200;

/** Conflicting renderings kept on a term, for the review of phase 2. */
const MAX_CONFLICTS = 5;

type TermKind = GlossaryEntry['kind'];
const TERM_KINDS: readonly TermKind[] = ['name', 'place', 'term', 'other'];

type TermData = {
	kind: TermKind;
	note: string;
	/** Other renderings the model proposed after this one was established. */
	conflicts?: Array<{ target: string; at: string }>;
};

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether `term` appears in `text` as a whole word (or phrase), ignoring case.
 * Letters and digits around it break the match, so "Ken" is not found in
 * "Kenji".
 */
export function containsTerm(text: string, term: string): boolean {
	const needle = term.trim();
	if (!needle) return false;
	const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(needle)}(?![\\p{L}\\p{N}])`, 'iu');
	return pattern.test(text);
}

function termData(row: typeof translationMemory.$inferSelect): TermData {
	const data = (row.data ?? {}) as Partial<TermData>;
	return {
		kind: TERM_KINDS.includes(data.kind as TermKind) ? (data.kind as TermKind) : 'other',
		note: typeof data.note === 'string' ? data.note : '',
		conflicts: Array.isArray(data.conflicts) ? data.conflicts : []
	};
}

/**
 * The glossary for one job: only the terms that appear in its source text
 * (D13), locked ones first, then the most frequent, at most GLOSSARY_LIMIT.
 */
export function loadGlossary(scope: MemoryScope, sourceText: string): GlossaryEntry[] {
	return db
		.select()
		.from(translationMemory)
		.where(scopeWhere(scope, 'term'))
		.all()
		.filter((row) => row.target && containsTerm(sourceText, row.source))
		.sort(
			(a, b) =>
				Number(b.locked) - Number(a.locked) ||
				b.occurrences - a.occurrences ||
				a.source.localeCompare(b.source)
		)
		.slice(0, GLOSSARY_LIMIT)
		.map((row) => {
			const data = termData(row);
			return { source: row.source, target: row.target!, kind: data.kind, note: data.note };
		});
}

/**
 * Save what a finished job learned. New terms come in unlocked. A known term
 * keeps its rendering: a different one from the model is only recorded as a
 * conflict (for the review). Terms of the glossary the job used count one
 * more occurrence.
 */
export function saveTerms(
	scope: MemoryScope,
	learned: readonly GlossaryEntry[],
	used: readonly GlossaryEntry[] = []
): void {
	if (learned.length === 0 && used.length === 0) return;
	const timestamp = new Date().toISOString();
	db.transaction((tx) => {
		const rows = tx.select().from(translationMemory).where(scopeWhere(scope, 'term')).all();
		const byKey = new Map(rows.map((row) => [row.source.trim().toLowerCase(), row]));
		const counted = new Set<string>();
		const bump = (row: typeof translationMemory.$inferSelect, data?: TermData) => {
			counted.add(row.id);
			tx.update(translationMemory)
				.set({
					occurrences: row.occurrences + 1,
					...(data ? { data } : {}),
					updatedAt: timestamp
				})
				.where(eq(translationMemory.id, row.id))
				.run();
		};
		for (const term of learned) {
			const source = term.source.trim();
			const target = term.target.trim();
			if (!source || !target) continue;
			const key = source.toLowerCase();
			const existing = byKey.get(key);
			if (!existing) {
				const inserted = tx
					.insert(translationMemory)
					.values({
						...scope,
						kind: 'term',
						source,
						target,
						data: {
							kind: TERM_KINDS.includes(term.kind) ? term.kind : 'other',
							note: term.note.trim().slice(0, 200)
						},
						origin: 'model',
						updatedAt: timestamp
					})
					.returning()
					.get();
				byKey.set(key, inserted);
				counted.add(inserted.id);
				continue;
			}
			if (counted.has(existing.id)) continue;
			const data = termData(existing);
			if (existing.target && existing.target.toLowerCase() !== target.toLowerCase()) {
				data.conflicts = [...(data.conflicts ?? []), { target, at: timestamp }].slice(
					-MAX_CONFLICTS
				);
			} else if (!data.note && term.note && !existing.locked) {
				data.note = term.note.trim().slice(0, 200);
			}
			bump(existing, data);
		}
		for (const term of used) {
			const existing = byKey.get(term.source.trim().toLowerCase());
			if (existing && !counted.has(existing.id)) bump(existing);
		}
	});
}

// ---------------------------------------------------------------------------
// Style notes
// ---------------------------------------------------------------------------

/** The user's style notes, oldest first. */
export function loadNotes(scope: MemoryScope): string[] {
	return db
		.select()
		.from(translationMemory)
		.where(scopeWhere(scope, 'note'))
		.orderBy(asc(translationMemory.updatedAt))
		.all()
		.map((row) => (row.target ?? '').trim())
		.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Episode summaries
// ---------------------------------------------------------------------------

/** Previous episodes whose summary goes with a job (§ 8.3, D14). */
export const PREVIOUS_SUMMARIES = 2;

export interface PreviousEpisodeSummary {
	/** e.g. "S01E02 · Osaka's Day". */
	label: string;
	summary: string;
	/** `memory`: written after its translation; `overview`: the TMDB plot. */
	from: 'memory' | 'overview';
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Save an episode's summary, unless the user locked the one already there. */
export function saveEpisodeSummary(
	scope: MemoryScope,
	episodeId: string,
	summary: string,
	data: { season: number; episode: number; jobId: string }
): void {
	const text = summary.trim();
	if (!text) return;
	const timestamp = new Date().toISOString();
	const existing = db
		.select()
		.from(translationMemory)
		.where(and(scopeWhere(scope, 'summary'), eq(translationMemory.source, episodeId)))
		.get();
	if (existing?.locked) return;
	if (existing) {
		db.update(translationMemory)
			.set({ target: text, data, origin: 'model', updatedAt: timestamp })
			.where(eq(translationMemory.id, existing.id))
			.run();
		return;
	}
	db.insert(translationMemory)
		.values({
			...scope,
			kind: 'summary',
			source: episodeId,
			target: text,
			data,
			origin: 'model',
			updatedAt: timestamp
		})
		.run();
}

/**
 * Summaries of the episodes just before `episodeId` in watching order, oldest
 * first. An episode without a saved summary gives its TMDB plot instead; one
 * with neither is left out. Specials (season 0) only precede other specials.
 */
export function loadPreviousSummaries(
	scope: MemoryScope,
	episodeId: string,
	count = PREVIOUS_SUMMARIES
): PreviousEpisodeSummary[] {
	const current = db
		.select({
			seriesId: episodes.seriesId,
			season: episodes.seasonNumber,
			episode: episodes.episodeNumber
		})
		.from(episodes)
		.where(eq(episodes.id, episodeId))
		.get();
	if (!current) return [];
	const earlier = db
		.select({
			id: episodes.id,
			season: episodes.seasonNumber,
			episode: episodes.episodeNumber,
			title: episodes.title,
			overview: episodes.overview
		})
		.from(episodes)
		.where(
			and(
				eq(episodes.seriesId, current.seriesId),
				current.season === 0 ? eq(episodes.seasonNumber, 0) : sql`${episodes.seasonNumber} > 0`,
				or(
					lt(episodes.seasonNumber, current.season),
					and(
						eq(episodes.seasonNumber, current.season),
						lt(episodes.episodeNumber, current.episode)
					)
				)
			)
		)
		.orderBy(sql`${episodes.seasonNumber} desc`, sql`${episodes.episodeNumber} desc`)
		.limit(count)
		.all()
		.reverse();
	if (earlier.length === 0) return [];
	const saved = new Map(
		db
			.select({ source: translationMemory.source, target: translationMemory.target })
			.from(translationMemory)
			.where(
				and(
					scopeWhere(scope, 'summary'),
					inArray(
						translationMemory.source,
						earlier.map((e) => e.id)
					)
				)
			)
			.all()
			.map((row) => [row.source, (row.target ?? '').trim()])
	);
	const out: PreviousEpisodeSummary[] = [];
	for (const e of earlier) {
		const label = `S${pad(e.season)}E${pad(e.episode)}${e.title ? ` · ${e.title}` : ''}`;
		const summary = saved.get(e.id);
		if (summary) out.push({ label, summary, from: 'memory' });
		else if (e.overview?.trim()) out.push({ label, summary: e.overview.trim(), from: 'overview' });
	}
	return out;
}

// ---------------------------------------------------------------------------
// The memory page: list, edit (locks), lock, delete
// ---------------------------------------------------------------------------

export type MemoryKind = 'character' | 'term' | 'note' | 'summary';

export interface MemoryEntryView {
	id: string;
	kind: MemoryKind;
	source: string;
	target: string | null;
	data: Record<string, unknown>;
	origin: string;
	locked: boolean;
	occurrences: number;
	updatedAt: string;
}

/** Target languages that have memory for a series or movie. */
export function memoryLanguages(scopeType: MemoryScope['scopeType'], scopeId: string): string[] {
	return db
		.selectDistinct({ language: translationMemory.targetLanguage })
		.from(translationMemory)
		.where(and(eq(translationMemory.scopeType, scopeType), eq(translationMemory.scopeId, scopeId)))
		.all()
		.map((row) => row.language)
		.sort();
}

export function listMemory(scope: MemoryScope): MemoryEntryView[] {
	return db
		.select()
		.from(translationMemory)
		.where(
			and(
				eq(translationMemory.scopeType, scope.scopeType),
				eq(translationMemory.scopeId, scope.scopeId),
				eq(translationMemory.targetLanguage, scope.targetLanguage),
				inArray(translationMemory.kind, ['character', 'term', 'note', 'summary'])
			)
		)
		.all()
		.map((row) => ({
			id: row.id,
			kind: row.kind as MemoryKind,
			source: row.source,
			target: row.target,
			data: (row.data ?? {}) as Record<string, unknown>,
			origin: row.origin,
			locked: row.locked,
			occurrences: row.occurrences,
			updatedAt: row.updatedAt
		}));
}

export type MemoryEdit =
	| { kind: 'character'; name: string; gender: CharacterGender; aliases: string[]; note: string }
	| { kind: 'term'; source: string; target: string; termKind: TermKind; note: string }
	| { kind: 'note'; text: string }
	| { kind: 'summary'; episodeId: string; text: string };

/**
 * A user edit: `id` changes that entry (its key included), no `id` adds one.
 * Every user edit locks the entry, so the model never changes it again.
 */
export function saveMemoryByUser(
	scope: MemoryScope,
	edit: MemoryEdit,
	id?: string
): MemoryEntryView {
	const timestamp = new Date().toISOString();
	const values = ((): { source: string; target: string | null; data: Record<string, unknown> } => {
		switch (edit.kind) {
			case 'character':
				return {
					source: edit.name.trim(),
					target: null,
					data: { gender: edit.gender, aliases: edit.aliases, note: edit.note.trim() }
				};
			case 'term':
				return {
					source: edit.source.trim(),
					target: edit.target.trim(),
					data: { kind: edit.termKind, note: edit.note.trim() }
				};
			case 'note':
				return { source: id ? '' : randomUUID(), target: edit.text.trim(), data: {} };
			case 'summary':
				return { source: edit.episodeId, target: edit.text.trim(), data: {} };
		}
	})();
	return db.transaction((tx) => {
		const current = id
			? tx
					.select()
					.from(translationMemory)
					.where(and(eq(translationMemory.id, id), scopeWhere(scope, edit.kind)))
					.get()
			: undefined;
		if (id && !current) throw new MemoryEntryNotFoundError();
		// A note keeps its key; a summary keeps its season and episode.
		const source = edit.kind === 'note' && current ? current.source : values.source;
		const data =
			edit.kind === 'summary' && current
				? { ...(current.data ?? {}), ...values.data }
				: values.data;
		const clash = tx
			.select({ id: translationMemory.id })
			.from(translationMemory)
			.where(and(scopeWhere(scope, edit.kind), eq(translationMemory.source, source)))
			.get();
		if (clash && clash.id !== current?.id) throw new MemoryEntryExistsError(source);
		const row = current
			? tx
					.update(translationMemory)
					.set({
						source,
						target: values.target,
						data,
						origin: 'user',
						locked: true,
						updatedAt: timestamp
					})
					.where(eq(translationMemory.id, current.id))
					.returning()
					.get()
			: tx
					.insert(translationMemory)
					.values({
						...scope,
						kind: edit.kind,
						source,
						target: values.target,
						data,
						origin: 'user',
						locked: true,
						updatedAt: timestamp
					})
					.returning()
					.get();
		return {
			id: row.id,
			kind: row.kind as MemoryKind,
			source: row.source,
			target: row.target,
			data: (row.data ?? {}) as Record<string, unknown>,
			origin: row.origin,
			locked: row.locked,
			occurrences: row.occurrences,
			updatedAt: row.updatedAt
		};
	});
}

export class MemoryEntryNotFoundError extends Error {
	constructor() {
		super('Memory entry not found');
		this.name = 'MemoryEntryNotFoundError';
	}
}

export class MemoryEntryExistsError extends Error {
	constructor(source: string) {
		super(`An entry for "${source}" already exists`);
		this.name = 'MemoryEntryExistsError';
	}
}

/** Lock or unlock an entry; false when it does not belong to the scope. */
export function setMemoryLocked(
	scopeType: MemoryScope['scopeType'],
	scopeId: string,
	id: string,
	locked: boolean
): boolean {
	const result = db
		.update(translationMemory)
		.set({ locked, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(translationMemory.id, id),
				eq(translationMemory.scopeType, scopeType),
				eq(translationMemory.scopeId, scopeId)
			)
		)
		.run();
	return result.changes > 0;
}

/** Delete an entry; false when it does not belong to the scope. */
export function deleteMemoryEntry(
	scopeType: MemoryScope['scopeType'],
	scopeId: string,
	id: string
): boolean {
	const result = db
		.delete(translationMemory)
		.where(
			and(
				eq(translationMemory.id, id),
				eq(translationMemory.scopeType, scopeType),
				eq(translationMemory.scopeId, scopeId)
			)
		)
		.run();
	return result.changes > 0;
}

/**
 * Translation memory per series or movie and target language. Phase 1 keeps
 * the character sheet (kind `character`); entries the user edited are locked
 * and the model never changes them.
 */

import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { translationMemory } from '#lib/server/db/schema.js';
import type { CharacterEntry, CharacterGender } from '../types.js';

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

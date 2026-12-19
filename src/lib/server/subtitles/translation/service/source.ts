/**
 * Which existing subtitle a translation starts from (plan § 6).
 *
 * Sources are subtitle rows of other languages whose file exists. Embedded
 * text tracks reach this list too, once the embedded-track extraction has
 * written them out as sidecars; image tracks (OCR) are not sources yet.
 *
 * Ranking, first criterion first:
 * 1. language: the configured order (default English, then the title's
 *    original language), then any other language;
 * 2. certain timing: a file that was synced beats one that never was;
 * 3. accessibility consistent with the requirement: HI for prefer-hi, plain
 *    otherwise (strict requirements only accept a matching source);
 * 4. format: ASS (styles, signs) before the others;
 * 5. score: hash match, then the higher match score.
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { decodeToUtf8 } from '../../encoding.js';
import { resolveStoredSubtitlePaths } from '../../subtitle-paths.js';
import type { TranslatableFormat } from '../types.js';

export interface TranslationSourceCandidate {
	subtitleId: string;
	language: string;
	format: TranslatableFormat;
	isForced: boolean;
	isHearingImpaired: boolean;
	wasSynced: boolean;
	syncOffset: number;
	matchScore: number | null;
	isHashMatch: boolean;
	movieFileId: string | null;
	path: string;
}

export interface LoadedTranslationSource {
	candidate: TranslationSourceCandidate;
	text: string;
	/** sha256 of the decoded text: part of the job's dedupe key. */
	hash: string;
}

const TRANSLATABLE_FORMATS = new Set<TranslatableFormat>(['srt', 'ass', 'ssa', 'vtt']);

/** Primary subtag, lower case: `pt-BR` → `pt`. */
export function baseLanguage(tag: string | null | undefined): string {
	return (tag ?? '').split(/[-_]/)[0].trim().toLowerCase();
}

/**
 * Resolve the configured source order: `original` becomes the title's
 * original language; duplicates and the target language are dropped.
 */
export function sourceLanguageOrder(
	configured: string[],
	originalLanguage: string | null | undefined,
	targetLanguage: string
): string[] {
	const target = baseLanguage(targetLanguage);
	const order: string[] = [];
	for (const entry of configured) {
		const lang = entry === 'original' ? baseLanguage(originalLanguage) : baseLanguage(entry);
		if (lang && lang !== target && !order.includes(lang)) order.push(lang);
	}
	return order;
}

function wantsHearingImpaired(requirement: SubtitleRequirement): boolean {
	return requirement.accessibility === 'require-hi' || requirement.accessibility === 'prefer-hi';
}

/**
 * Notes for the hearing impaired are not removed or added yet (phase 2), so a
 * source must already match a strict requirement: plain for `exclude-hi`,
 * HI for `require-hi`.
 */
export function accessibilityAllows(
	requirement: SubtitleRequirement,
	sourceIsHi: boolean
): boolean {
	if (requirement.accessibility === 'exclude-hi') return !sourceIsHi;
	if (requirement.accessibility === 'require-hi') return sourceIsHi;
	return true;
}

/** Sort key, lower is better. Exported for tests. */
export function rankSource(
	candidate: Omit<TranslationSourceCandidate, 'path'>,
	requirement: SubtitleRequirement,
	languageOrder: string[]
): number[] {
	const langIndex = languageOrder.indexOf(baseLanguage(candidate.language));
	return [
		langIndex === -1 ? languageOrder.length : langIndex,
		candidate.wasSynced ? 0 : 1,
		candidate.isHearingImpaired === wantsHearingImpaired(requirement) ? 0 : 1,
		candidate.format === 'ass' || candidate.format === 'ssa' ? 0 : 1,
		candidate.isHashMatch ? 0 : 1,
		-(candidate.matchScore ?? 0)
	];
}

function compareRanks(a: number[], b: number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

type SubtitleRow = typeof subtitles.$inferSelect;

function toCandidate(row: SubtitleRow, path: string): TranslationSourceCandidate {
	return {
		subtitleId: row.id,
		language: row.language,
		format: row.format as TranslatableFormat,
		isForced: Boolean(row.isForced),
		isHearingImpaired: Boolean(row.isHearingImpaired),
		wasSynced: Boolean(row.wasSynced),
		syncOffset: row.syncOffset ?? 0,
		matchScore: row.matchScore ?? null,
		isHashMatch: Boolean(row.isHashMatch),
		movieFileId: row.movieFileId ?? null,
		path
	};
}

/**
 * Usable sources for a movie or an episode and a missing requirement, best
 * first. Only files that exist on disk are listed.
 */
export async function listSourceCandidates(
	owner: { movieId?: string | null; episodeId?: string | null },
	requirement: SubtitleRequirement,
	options: { sourceLanguages: string[]; originalLanguage?: string | null }
): Promise<TranslationSourceCandidate[]> {
	const rows = db
		.select()
		.from(subtitles)
		.where(
			owner.movieId
				? eq(subtitles.movieId, owner.movieId)
				: eq(subtitles.episodeId, owner.episodeId ?? '')
		)
		.all();
	const target = baseLanguage(requirement.tag);
	const forcedWanted = requirement.variant === 'forced';
	const usable = rows.filter(
		(row) =>
			row.origin !== 'ai_translation' &&
			baseLanguage(row.language) !== target &&
			TRANSLATABLE_FORMATS.has(row.format as TranslatableFormat) &&
			Boolean(row.isForced) === forcedWanted &&
			accessibilityAllows(requirement, Boolean(row.isHearingImpaired))
	);
	if (usable.length === 0) return [];

	const paths = await resolveStoredSubtitlePaths(usable);
	const order = sourceLanguageOrder(options.sourceLanguages, options.originalLanguage, target);
	const candidates: TranslationSourceCandidate[] = [];
	for (const row of usable) {
		const path = paths.get(row.id);
		if (!path) continue;
		try {
			const info = await stat(path);
			if (!info.isFile() || info.size === 0) continue;
		} catch {
			continue;
		}
		candidates.push(toCandidate(row, path));
	}
	return candidates
		.map((c) => ({ c, rank: rankSource(c, requirement, order) }))
		.sort((a, b) => compareRanks(a.rank, b.rank))
		.map(({ c }) => c);
}

export function hashSourceText(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

export async function loadSource(
	candidate: TranslationSourceCandidate
): Promise<LoadedTranslationSource> {
	const text = decodeToUtf8(await readFile(candidate.path));
	return { candidate, text, hash: hashSourceText(text) };
}

/** The source a job recorded, read again; null when the row or its file is gone. */
export async function loadSourceById(subtitleId: string): Promise<LoadedTranslationSource | null> {
	const row = db.select().from(subtitles).where(eq(subtitles.id, subtitleId)).get();
	if (!row || !TRANSLATABLE_FORMATS.has(row.format as TranslatableFormat)) return null;
	const path = (await resolveStoredSubtitlePaths([row])).get(row.id);
	if (!path) return null;
	try {
		return await loadSource(toCandidate(row, path));
	} catch {
		return null;
	}
}

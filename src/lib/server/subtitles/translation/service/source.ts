/**
 * Which existing subtitle a translation starts from (plan § 6).
 *
 * Sources are subtitle rows of other languages whose file exists, and the
 * text tracks inside the video (embedded-source.ts). "Signs and Songs" and
 * forced tracks are not sources; image tracks (OCR) are not sources yet.
 *
 * Ranking, first criterion first:
 * 1. language: the configured order (default English, then the title's
 *    original language), then any other language;
 * 2. certain timing: a track inside the video, or a file that was synced,
 *    beats a file that never was (a sidecar from another release drifts);
 * 3. accessibility consistent with the requirement: HI for prefer-hi, plain
 *    otherwise (strict requirements only accept a matching source);
 * 4. format: ASS (styles, signs) before the others;
 * 5. score: hash match, then the higher match score;
 * 6. the video's default track before the others.
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { decodeToUtf8 } from '../../encoding.js';
import { resolveStoredSubtitlePaths } from '../../subtitle-paths.js';
import { stripLeakedAssFields } from '../../subtitle-content.js';
import type { EmbeddedSubtitleTrack } from '../../sync/embedded-tracks.js';
import type { TranslatableFormat } from '../types.js';
import {
	isPartialTrack,
	probeSubtitleTracks,
	readEmbeddedTrack,
	sourceTracks,
	videoFileFor,
	type VideoFile
} from './embedded-source.js';

export interface TranslationSourceCandidate {
	/** `sidecar`: a subtitle row; `embedded`: a text track inside the video. */
	kind: 'sidecar' | 'embedded';
	/** The subtitle row id, or `embedded:<stream index>` for a track inside the video. */
	subtitleId: string;
	/** Stream index of an embedded track. */
	streamIndex: number | null;
	/** Track title of an embedded track, e.g. "Full Subs (Tomo/Mabby)". */
	trackTitle: string | null;
	isDefault: boolean;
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
 * Notes for the hearing impaired can be removed (an HI source serves a plain
 * subtitle) but not invented: `require-hi` needs an HI source.
 */
export function accessibilityAllows(
	requirement: SubtitleRequirement,
	sourceIsHi: boolean
): boolean {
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
		-(candidate.matchScore ?? 0),
		candidate.isDefault ? 0 : 1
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
		kind: 'sidecar',
		subtitleId: row.id,
		streamIndex: null,
		trackTitle: null,
		isDefault: false,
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

export const EMBEDDED_ID_PREFIX = 'embedded:';

function embeddedCandidate(
	track: EmbeddedSubtitleTrack,
	video: VideoFile
): Omit<TranslationSourceCandidate, 'path'> & { path: string } {
	return {
		kind: 'embedded',
		subtitleId: `${EMBEDDED_ID_PREFIX}${track.index}`,
		streamIndex: track.index,
		trackTitle: track.title ?? null,
		isDefault: Boolean(track.isDefault),
		language: track.language,
		format: ASS_TRACK_CODECS.has(track.codec) ? 'ass' : 'srt',
		isForced: track.forced,
		isHearingImpaired: track.hearingImpaired,
		// The video's own timing.
		wasSynced: true,
		syncOffset: 0,
		matchScore: null,
		isHashMatch: true,
		movieFileId: video.movieFileId,
		path: video.path
	};
}

const ASS_TRACK_CODECS = new Set(['ass', 'ssa']);

/**
 * Usable sources for a movie or an episode and a missing requirement, best
 * first: subtitle files that exist on disk and the video's own text tracks.
 */
export async function listSourceCandidates(
	owner: { movieId?: string | null; episodeId?: string | null },
	requirement: SubtitleRequirement,
	options: {
		sourceLanguages: string[];
		originalLanguage?: string | null;
		/** Leave out the video's tracks (tests, or when the file must not be read). */
		embedded?: boolean;
	}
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
	const paths = usable.length ? await resolveStoredSubtitlePaths(usable) : new Map();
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
	if (options.embedded !== false && !forcedWanted) {
		const video = await videoFileFor(owner);
		if (video) {
			for (const track of sourceTracks(await probeSubtitleTracks(video))) {
				const lang = baseLanguage(track.language);
				if (!lang || lang === 'und' || lang === target) continue;
				if (!accessibilityAllows(requirement, track.hearingImpaired)) continue;
				candidates.push(embeddedCandidate(track, video));
			}
		}
	}
	return candidates
		.map((c) => ({ c, rank: rankSource(c, requirement, order) }))
		.sort((a, b) => compareRanks(a.rank, b.rank))
		.map(({ c }) => c);
}

/**
 * A full subtitle track in another language made of images (PGS, VobSub): it
 * would be a source after OCR, which is not done.
 */
export function isImageOnlySourceTrack(
	track: EmbeddedSubtitleTrack,
	requirement: SubtitleRequirement
): boolean {
	const lang = baseLanguage(track.language);
	return (
		requirement.variant !== 'forced' &&
		track.kind === 'image' &&
		!track.commentary &&
		!isPartialTrack(track) &&
		lang !== '' &&
		lang !== 'und' &&
		lang !== baseLanguage(requirement.tag) &&
		accessibilityAllows(requirement, track.hearingImpaired)
	);
}

/**
 * Whether the video has such an image track: tells "only image subtitles"
 * apart from "no subtitle at all" when a plan finds no source.
 */
export async function hasImageOnlySource(
	owner: { movieId?: string | null; episodeId?: string | null },
	requirement: SubtitleRequirement
): Promise<boolean> {
	if (requirement.variant === 'forced') return false;
	const video = await videoFileFor(owner);
	if (!video) return false;
	return (await probeSubtitleTracks(video)).some((t) => isImageOnlySourceTrack(t, requirement));
}

export function hashSourceText(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

export async function loadSource(
	candidate: TranslationSourceCandidate
): Promise<LoadedTranslationSource> {
	if (candidate.kind === 'embedded') {
		const read = await readEmbeddedTrack(
			{ path: candidate.path, movieFileId: candidate.movieFileId, subtitleLanguages: null },
			candidate.streamIndex ?? -1
		);
		if (!read) throw new Error('The subtitle track inside the video cannot be read');
		const loaded = { ...candidate, format: read.format };
		return { candidate: loaded, text: read.text, hash: hashSourceText(read.text) };
	}
	let text = decodeToUtf8(await readFile(candidate.path));
	// A file saved before downloads were cleaned can still carry ASS fields
	// in its SRT text: the model would copy them and count them as length.
	if (candidate.format === 'srt' || candidate.format === 'vtt') {
		text = stripLeakedAssFields(text).text;
	}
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

/**
 * A job's source, read again: its subtitle row, or its track inside the
 * video. Null when the row, the file or the track is gone.
 */
export async function loadJobSource(job: {
	movieId: string | null;
	episodeId: string | null;
	sourceKind: string;
	sourceSubtitleId: string | null;
	sourceStreamIndex: number | null;
}): Promise<LoadedTranslationSource | null> {
	if (job.sourceKind !== 'embedded') {
		return job.sourceSubtitleId ? loadSourceById(job.sourceSubtitleId) : null;
	}
	if (job.sourceStreamIndex === null) return null;
	const video = await videoFileFor(job);
	if (!video) return null;
	const track = (await probeSubtitleTracks(video)).find((t) => t.index === job.sourceStreamIndex);
	if (!track || track.kind !== 'text') return null;
	try {
		return await loadSource(embeddedCandidate(track, video));
	} catch {
		return null;
	}
}

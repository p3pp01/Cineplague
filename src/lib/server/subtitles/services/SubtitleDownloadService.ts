/**
 * Subtitle Download Service
 *
 * Handles downloading subtitles from providers, saving to disk, and
 * registering them in the database.
 *
 * Integrity guarantees:
 * - Content is sniffed for its real format (never dictated by the provider's
 *   claimed filename/format), including ZIP archives.
 * - The file is written to a temp path in the target directory and renamed
 *   into place, so a partial write never replaces a good subtitle.
 * - The old row/file, the new row and the history entry move together in one
 *   DB transaction; on failure the previous file state is restored.
 */

import { siblingTempPath } from '../temp-path.js';
import { db } from '#lib/server/db/index.js';
import {
	subtitles,
	subtitleHistory,
	subtitleBlacklist,
	movies,
	episodes,
	series,
	movieFiles,
	episodeFiles,
	rootFolders
} from '#lib/server/db/schema.js';
import { eq, and, inArray, isNull } from 'drizzle-orm';
import { releaseNamesOtherEpisode } from '../acquisition.js';
import { randomUUID } from 'node:crypto';
import { writeFile, unlink, rename } from 'node:fs/promises';
import { applyMediaFileMode, ensureMediaDirectory } from '#lib/server/filesystem/mkdir-helpers.js';
import { existsSync } from 'node:fs';
import { dirname, join, basename, extname } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { getSubtitleSyncService } from './SubtitleSyncService';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/index.js';
import { assertSubtitleDownloadUrlSafe } from '../download-safety.js';
import { subtitleBytesToUtf8 } from '../encoding.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

/**
 * Hostile/misbehaving providers must not be able to exhaust memory: subtitles
 * are tiny, so anything beyond these caps is rejected before extraction.
 */
const MAX_SUBTITLE_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB (multi-sub archives)
const MAX_SUBTITLE_ARCHIVE_ENTRIES = 200;
const MAX_SUBTITLE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB
import { normalizeLanguageTag } from '#lib/server/languages/normalize.js';
import type {
	SubtitleSearchResult,
	SubtitleDownloadResult,
	SubtitleFormat,
	BlacklistReason
} from '../types';
import { getSubtitleProviderManager } from './SubtitleProviderManager';
import { isThrottleableError } from '../errors/ProviderErrors';
import { resolveDestructivePathWithinBase, resolveStoredSubtitlePath } from '../subtitle-paths';
import {
	detectSubtitleFormatFromContent,
	isZipContent,
	selectSubtitleZipEntry,
	stripLeakedAssFields,
	type ZipEntryLike
} from '../subtitle-content';
import { isRarContent, readRarEntries } from '../archive-rar';
import AdmZip from 'adm-zip';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { languageSatisfies } from '../requirement-matcher.js';
import { extractEmbeddedSubtitle, type EmbeddedExtractOptions } from '../embedded/extract.js';

/** Where saved subtitle content came from, and what to record about it. */
interface SubtitleSource {
	language: string;
	isForced: boolean;
	isHearingImpaired: boolean;
	providerId: string | null;
	providerName: string;
	providerSubtitleId: string | null;
	matchScore: number | null;
	isHashMatch: boolean;
	/** 'embedded': a track of the video itself, written out without download or sync */
	origin: 'provider' | 'embedded' | 'ai_translation';
	/** AI translations: the row translated from, the job, and the source's timing state. */
	translation?: {
		sourceSubtitleId: string | null;
		jobId: string;
		wasSynced: boolean;
		syncOffset: number;
	};
}

/**
 * An AI translation would replace a subtitle that did not come from AI (or an
 * untracked file in its place): nothing was written.
 */
export class SubtitleTranslationSupersededError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SubtitleTranslationSupersededError';
	}
}

/** Who an AI translation is for, and where it came from. */
export interface SaveTranslatedSubtitleInput {
	movieId?: string;
	episodeId?: string;
	movieFileId?: string | null;
	language: string;
	isForced: boolean;
	isHearingImpaired: boolean;
	/** Shown in the history, e.g. "AI translation (Anthropic · claude-sonnet-5-5)". */
	providerName: string;
	jobId: string;
	sourceSubtitleId: string | null;
	sourceWasSynced: boolean;
	sourceSyncOffset: number;
}

/**
 * Service for downloading and managing subtitle files
 */
export class SubtitleDownloadService {
	private static instance: SubtitleDownloadService | null = null;

	private constructor() {}

	static getInstance(): SubtitleDownloadService {
		if (!SubtitleDownloadService.instance) {
			SubtitleDownloadService.instance = new SubtitleDownloadService();
		}
		return SubtitleDownloadService.instance;
	}

	/**
	 * Download a subtitle for a movie
	 */
	async downloadForMovie(
		movieId: string,
		result: SubtitleSearchResult,
		options?: { movieFileId?: string }
	): Promise<SubtitleDownloadResult> {
		// Get movie and file info
		const movie = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
		if (!movie[0]) {
			throw new Error(`Movie not found: ${movieId}`);
		}

		// Resolve the target movie file. Explicit option wins, then the
		// movieFileId tagged on the search result (per-file search), then the
		// first file as a final fallback.
		const targetMovieFileId = options?.movieFileId ?? result.movieFileId;
		let file;
		if (targetMovieFileId) {
			const specificFile = await db
				.select()
				.from(movieFiles)
				.where(and(eq(movieFiles.id, targetMovieFileId), eq(movieFiles.movieId, movieId)))
				.limit(1);
			file = specificFile[0];
		} else {
			const files = await db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
			file = files[0];
		}
		if (!file) {
			throw new Error(
				targetMovieFileId
					? `No file found for movie ${movieId} with movieFileId ${targetMovieFileId}`
					: `No file found for movie: ${movieId}`
			);
		}

		// Get root folder
		const rootFolder = movie[0].rootFolderId
			? await db
					.select()
					.from(rootFolders)
					.where(eq(rootFolders.id, movie[0].rootFolderId))
					.limit(1)
			: null;

		// Check if root folder is read-only
		if (rootFolder?.[0]?.readOnly) {
			throw new Error('Cannot download subtitles to read-only folder');
		}

		const rootPath = rootFolder?.[0]?.path || '';
		const mediaPath = join(rootPath, movie[0].path);

		// Download and save
		return this.downloadAndSave(result, {
			movieId,
			movieFileId: targetMovieFileId ?? null,
			mediaPath,
			videoFileName: basename(file.relativePath),
			format: result.format,
			disableAutoSync: movie[0].scoringProfileId === 'streamer'
		});
	}

	/**
	 * Download a subtitle for an episode
	 */
	async downloadForEpisode(
		episodeId: string,
		result: SubtitleSearchResult
	): Promise<SubtitleDownloadResult> {
		// Get episode, series, and file info
		const episode = await db.select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
		if (!episode[0]) {
			throw new Error(`Episode not found: ${episodeId}`);
		}

		const seriesData = await db
			.select()
			.from(series)
			.where(eq(series.id, episode[0].seriesId))
			.limit(1);
		if (!seriesData[0]) {
			throw new Error(`Series not found for episode: ${episodeId}`);
		}

		const files = await db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, episode[0].seriesId));
		const file = files.find((f) => {
			const ids = f.episodeIds as string[] | null;
			return ids?.includes(episodeId);
		});
		if (!file) {
			throw new Error(`No file found for episode: ${episodeId}`);
		}

		// Get root folder
		const rootFolder = seriesData[0].rootFolderId
			? await db
					.select()
					.from(rootFolders)
					.where(eq(rootFolders.id, seriesData[0].rootFolderId))
					.limit(1)
			: null;

		// Check if root folder is read-only
		if (rootFolder?.[0]?.readOnly) {
			throw new Error('Cannot download subtitles to read-only folder');
		}

		const rootPath = rootFolder?.[0]?.path || '';
		const mediaPath = join(rootPath, seriesData[0].path, dirname(file.relativePath));

		// Every episode the video file covers (multi-episode files list several),
		// so season-pack archives yield this file's entry and never a sibling's.
		const fileEpisodeIds = (file.episodeIds as string[] | null) ?? [episodeId];
		const fileEpisodes = await db
			.select({ seasonNumber: episodes.seasonNumber, episodeNumber: episodes.episodeNumber })
			.from(episodes)
			.where(inArray(episodes.id, fileEpisodeIds));
		const episodeNumbers = fileEpisodes
			.filter((ep) => ep.seasonNumber === episode[0].seasonNumber)
			.map((ep) => ep.episodeNumber);
		if (!episodeNumbers.includes(episode[0].episodeNumber)) {
			episodeNumbers.push(episode[0].episodeNumber);
		}

		// A result whose release name states another episode is that episode's
		// subtitle, whichever provider listed it for this one.
		const otherEpisode = releaseNamesOtherEpisode(result.releaseName, {
			season: episode[0].seasonNumber,
			episodeNumbers,
			absoluteEpisode: episode[0].absoluteEpisodeNumber
		});
		if (otherEpisode) {
			throw new Error(`Subtitle release "${result.releaseName}" is for ${otherEpisode}`);
		}

		// Download and save
		return this.downloadAndSave(result, {
			episodeId,
			mediaPath,
			videoFileName: basename(file.relativePath),
			season: episode[0].seasonNumber,
			episodeNumbers,
			format: result.format,
			disableAutoSync: seriesData[0].scoringProfileId === 'streamer'
		});
	}

	/**
	 * Write a movie's embedded subtitle track that satisfies the requirement
	 * out as a sidecar and register it. Null when the video has no such
	 * track, or reading it failed.
	 */
	async extractEmbeddedForMovie(
		movieId: string,
		requirement: SubtitleRequirement,
		opts: EmbeddedExtractOptions
	): Promise<SubtitleDownloadResult | null> {
		const movie = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
		if (!movie[0]) throw new Error(`Movie not found: ${movieId}`);
		const files = await db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
		// Several files (editions, parts): a sidecar is named after one video, so
		// only a single-file movie gets one.
		if (files.length !== 1) return null;
		const file = files[0];
		const rootPath = await this.writableRootPath(movie[0].rootFolderId);
		if (rootPath === null) return null;
		const mediaPath = join(rootPath, movie[0].path);

		return this.extractAndSave(requirement, opts, file.mediaInfo, {
			movieId,
			movieFileId: file.id,
			mediaPath,
			videoPath: join(mediaPath, file.relativePath),
			videoFileName: basename(file.relativePath)
		});
	}

	/** Episode counterpart of {@link extractEmbeddedForMovie}. */
	async extractEmbeddedForEpisode(
		episodeId: string,
		requirement: SubtitleRequirement,
		opts: EmbeddedExtractOptions
	): Promise<SubtitleDownloadResult | null> {
		const episode = await db.select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
		if (!episode[0]) throw new Error(`Episode not found: ${episodeId}`);
		const seriesData = await db
			.select()
			.from(series)
			.where(eq(series.id, episode[0].seriesId))
			.limit(1);
		if (!seriesData[0]) throw new Error(`Series not found for episode: ${episodeId}`);
		const files = await db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, episode[0].seriesId));
		const file = files.find((f) => (f.episodeIds as string[] | null)?.includes(episodeId));
		if (!file) return null;
		const rootPath = await this.writableRootPath(seriesData[0].rootFolderId);
		if (rootPath === null) return null;
		const seriesPath = join(rootPath, seriesData[0].path);

		return this.extractAndSave(requirement, opts, file.mediaInfo, {
			episodeId,
			mediaPath: join(seriesPath, dirname(file.relativePath)),
			videoPath: join(seriesPath, file.relativePath),
			videoFileName: basename(file.relativePath)
		});
	}

	/**
	 * Save an AI translation next to the video: same naming, atomic write and
	 * history as any other subtitle, but it never replaces a subtitle that did
	 * not come from AI (SubtitleTranslationSupersededError) and it is not
	 * re-synced (its timing is the source's).
	 */
	async saveTranslated(
		content: Buffer,
		input: SaveTranslatedSubtitleInput
	): Promise<SubtitleDownloadResult> {
		const source: SubtitleSource = {
			language: input.language,
			isForced: input.isForced,
			isHearingImpaired: input.isHearingImpaired,
			providerId: null,
			providerName: input.providerName,
			providerSubtitleId: `job:${input.jobId}`,
			matchScore: null,
			isHashMatch: false,
			origin: 'ai_translation',
			translation: {
				sourceSubtitleId: input.sourceSubtitleId,
				jobId: input.jobId,
				wasSynced: input.sourceWasSynced,
				syncOffset: input.sourceSyncOffset
			}
		};

		if (input.movieId) {
			const movie = await db.select().from(movies).where(eq(movies.id, input.movieId)).limit(1);
			if (!movie[0]) throw new Error(`Movie not found: ${input.movieId}`);
			const files = await db.select().from(movieFiles).where(eq(movieFiles.movieId, input.movieId));
			const file = input.movieFileId
				? files.find((f) => f.id === input.movieFileId)
				: files.length === 1
					? files[0]
					: undefined;
			if (!file) throw new Error('No single video file to name the subtitle after');
			const rootPath = await this.writableRootPath(movie[0].rootFolderId);
			if (rootPath === null) throw new Error('The root folder is read-only');
			const mediaPath = join(rootPath, movie[0].path);
			return this.saveSubtitleContent(content, source, {
				movieId: input.movieId,
				movieFileId: file.id,
				mediaPath,
				videoFileName: basename(file.relativePath)
			});
		}

		if (!input.episodeId) throw new Error('A movie or an episode is required');
		const episode = await db
			.select()
			.from(episodes)
			.where(eq(episodes.id, input.episodeId))
			.limit(1);
		if (!episode[0]) throw new Error(`Episode not found: ${input.episodeId}`);
		const seriesData = await db
			.select()
			.from(series)
			.where(eq(series.id, episode[0].seriesId))
			.limit(1);
		if (!seriesData[0]) throw new Error(`Series not found for episode: ${input.episodeId}`);
		const files = await db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, episode[0].seriesId));
		const file = files.find((f) => (f.episodeIds as string[] | null)?.includes(input.episodeId!));
		if (!file) throw new Error('The episode has no video file');
		const rootPath = await this.writableRootPath(seriesData[0].rootFolderId);
		if (rootPath === null) throw new Error('The root folder is read-only');
		const seriesPath = join(rootPath, seriesData[0].path);
		return this.saveSubtitleContent(content, source, {
			episodeId: input.episodeId,
			mediaPath: join(seriesPath, dirname(file.relativePath)),
			videoFileName: basename(file.relativePath)
		});
	}

	/**
	 * Write new content over an AI translation already saved (undoing its
	 * review): same file, atomic replace, media servers told. Only AI
	 * subtitles are rewritten.
	 */
	async rewriteTranslated(subtitleId: string, content: Buffer): Promise<{ size: number }> {
		const row = (await db.select().from(subtitles).where(eq(subtitles.id, subtitleId)).limit(1))[0];
		if (!row) throw new Error(`Subtitle not found: ${subtitleId}`);
		if (row.origin !== 'ai_translation') throw new Error('Only AI subtitles can be rewritten');
		const path = await resolveStoredSubtitlePath(row);
		if (!path || !existsSync(path)) throw new Error('Subtitle file not found');
		const finalPath = await resolveDestructivePathWithinBase(dirname(path), basename(path));
		if (!finalPath) throw new Error('Refusing to replace a retargeted subtitle symlink');
		const tempPath = siblingTempPath(finalPath);
		try {
			await writeFile(tempPath, content);
			await rename(tempPath, finalPath);
			await applyMediaFileMode(finalPath);
		} catch (error) {
			await this.safeUnlink(tempPath);
			throw error;
		}
		await db.update(subtitles).set({ size: content.length }).where(eq(subtitles.id, subtitleId));
		getMediaBrowserNotifier().queueUpdate(finalPath, 'Modified', 'upgrade');
		return { size: content.length };
	}

	/** Root folder path, '' when there is none, null when it is read-only. */
	private async writableRootPath(rootFolderId: string | null): Promise<string | null> {
		if (!rootFolderId) return '';
		const rootFolder = await db
			.select()
			.from(rootFolders)
			.where(eq(rootFolders.id, rootFolderId))
			.limit(1);
		if (rootFolder[0]?.readOnly) return null;
		return rootFolder[0]?.path ?? '';
	}

	private async extractAndSave(
		requirement: SubtitleRequirement,
		opts: EmbeddedExtractOptions,
		mediaInfo: { subtitleLanguages?: string[] } | null | undefined,
		target: {
			movieId?: string;
			episodeId?: string;
			movieFileId?: string | null;
			mediaPath: string;
			videoPath: string;
			videoFileName: string;
		}
	): Promise<SubtitleDownloadResult | null> {
		// The scan already listed the file's subtitle languages: skip reading
		// the file when none can match.
		const languages = mediaInfo?.subtitleLanguages;
		if (
			languages &&
			!languages.some((language) =>
				languageSatisfies(normalizeLanguageTag(language), requirement.tag)
			)
		) {
			return null;
		}

		const extraction = await extractEmbeddedSubtitle(target.videoPath, requirement, opts);
		if (!extraction) return null;
		const { track } = extraction;
		return this.saveSubtitleContent(
			extraction.content,
			{
				language: track.language,
				isForced: track.forced,
				isHearingImpaired: track.hearingImpaired,
				providerId: null,
				providerName: extraction.method === 'ocr' ? 'Embedded track (OCR)' : 'Embedded track',
				providerSubtitleId: `stream:${track.index}`,
				matchScore: null,
				isHashMatch: false,
				origin: 'embedded'
			},
			target
		);
	}

	/**
	 * Delete a subtitle
	 */
	async delete(
		subtitleId: string,
		addToBlacklist: boolean = false,
		reason?: BlacklistReason
	): Promise<void> {
		// Get subtitle record
		const subtitle = await db.select().from(subtitles).where(eq(subtitles.id, subtitleId)).limit(1);
		if (!subtitle[0]) {
			throw new Error(`Subtitle not found: ${subtitleId}`);
		}

		// Get full path before deleting the row.
		const fullPath = await resolveStoredSubtitlePath(subtitle[0]);

		// Row delete + history + blacklist move together so a failed history
		// insert cannot leave the subtitle row gone without an audit entry.
		db.transaction((tx) => {
			if (addToBlacklist && subtitle[0].providerId && subtitle[0].providerSubtitleId) {
				tx.insert(subtitleBlacklist)
					.values({
						movieId: subtitle[0].movieId,
						episodeId: subtitle[0].episodeId,
						providerId: subtitle[0].providerId,
						providerSubtitleId: subtitle[0].providerSubtitleId,
						language: subtitle[0].language,
						reason
					})
					.run();
			}

			tx.insert(subtitleHistory)
				.values({
					movieId: subtitle[0].movieId,
					episodeId: subtitle[0].episodeId,
					action: 'deleted',
					language: subtitle[0].language,
					providerId: subtitle[0].providerId,
					providerName: undefined,
					providerSubtitleId: subtitle[0].providerSubtitleId
				})
				.run();

			tx.delete(subtitles).where(eq(subtitles.id, subtitleId)).run();
		});

		const safeFullPath = fullPath
			? await resolveDestructivePathWithinBase(dirname(fullPath), basename(fullPath))
			: null;
		if (safeFullPath && existsSync(safeFullPath)) {
			try {
				await unlink(safeFullPath);
				logger.debug({ path: safeFullPath }, 'Deleted subtitle file');
			} catch (error) {
				logger.warn(
					{ path: fullPath, error: error instanceof Error ? error.message : String(error) },
					'Failed to delete subtitle file after row removal'
				);
			}
		}

		if (fullPath) {
			getMediaBrowserNotifier().queueUpdate(fullPath, 'Deleted', 'delete');
		}

		logger.info(
			{
				subtitleId,
				blacklisted: addToBlacklist
			},
			'Subtitle deleted'
		);
	}

	/**
	 * Remove from blacklist
	 */
	async removeFromBlacklist(blacklistId: string): Promise<void> {
		await db.delete(subtitleBlacklist).where(eq(subtitleBlacklist.id, blacklistId));
	}

	/**
	 * Download and save a subtitle file
	 */
	private async downloadAndSave(
		result: SubtitleSearchResult,
		options: {
			movieId?: string;
			episodeId?: string;
			movieFileId?: string | null;
			mediaPath: string;
			videoFileName: string;
			/** Episode downloads only: used to pick the right entry from season packs. */
			season?: number;
			episodeNumbers?: number[];
			format: SubtitleFormat;
			disableAutoSync?: boolean;
		}
	): Promise<SubtitleDownloadResult> {
		const providerManager = getSubtitleProviderManager();

		// Get provider instance
		const provider = await providerManager.getProviderInstance(result.providerId);
		if (!provider) {
			throw new Error(`Provider not available: ${result.providerId}`);
		}

		// Screen the provider-supplied URL before the download attempt: a rejected
		// target is a policy refusal, not a provider failure, so it must not feed
		// the provider's error/throttle state.
		await assertSubtitleDownloadUrlSafe(result);

		// Download subtitle content (rate-limited via the provider's shared limiter)
		let content: Buffer;
		try {
			await providerManager.acquireRateLimit(result.providerId);
			content = await provider.download(result);
		} catch (error) {
			logger.error(
				{
					provider: result.providerName,
					error: error instanceof Error ? error.message : String(error)
				},
				'Failed to download subtitle'
			);

			// Record the error for throttling (like Bazarr's throttle_callback)
			// This ensures download-phase errors (e.g. DownloadLimitExceeded, TooManyRequests)
			// trigger provider throttling, not just search-phase errors
			if (isThrottleableError(error) || error instanceof Error) {
				await providerManager.recordError(result.providerId, error as Error).catch((e) => {
					logger.warn(
						{ error: e instanceof Error ? e.message : String(e) },
						'Failed to record download error for throttling'
					);
				});
			}

			throw error;
		}

		// The download used up the provider's quota: pause it until the reset
		// instead of letting the next download fail.
		const quotaResetTime = provider.takeQuotaExhaustion?.();
		if (quotaResetTime) {
			await providerManager.recordQuotaExhausted(result.providerId, quotaResetTime).catch((e) => {
				logger.warn(
					{ error: e instanceof Error ? e.message : String(e) },
					'Failed to record the provider quota'
				);
			});
		}

		// Size cap before any parsing/extraction.
		if (content.length > MAX_SUBTITLE_DOWNLOAD_BYTES) {
			throw new Error(
				`Downloaded subtitle payload from ${result.providerName} is too large (${Math.round(
					content.length / (1024 * 1024)
				)} MB)`
			);
		}

		// Handle archives: choose the entry that matches the requirement.
		if (isZipContent(content)) {
			content = this.extractSubtitleFromZip(content, result, options);
		} else if (isRarContent(content)) {
			content = await this.extractSubtitleFromRar(content, result, options);
		}

		return this.saveSubtitleContent(
			content,
			{
				language: result.language,
				isForced: result.isForced,
				isHearingImpaired: result.isHearingImpaired,
				providerId: result.providerId,
				providerName: result.providerName,
				providerSubtitleId: result.providerSubtitleId,
				matchScore: result.matchScore,
				isHashMatch: result.isHashMatch,
				origin: 'provider'
			},
			options
		);
	}

	/**
	 * Write subtitle content next to the video and register it: sniff the
	 * format, store as UTF-8, place the file atomically, swap the row and add
	 * the history entry in one transaction, notify media servers, then sync
	 * (provider subtitles only: an embedded track is already timed).
	 */
	private async saveSubtitleContent(
		content: Buffer,
		source: SubtitleSource,
		options: {
			movieId?: string;
			episodeId?: string;
			movieFileId?: string | null;
			mediaPath: string;
			videoFileName: string;
			disableAutoSync?: boolean;
		}
	): Promise<SubtitleDownloadResult> {
		const result = source;

		// The provider's claimed format is advisory only; sniff the real one.
		const detectedFormat = detectSubtitleFormatFromContent(content);
		if (detectedFormat === 'unknown') {
			throw new Error(
				`Downloaded content from ${result.providerName} is not a recognized subtitle format`
			);
		}

		// Store text subtitles as UTF-8: providers often serve Windows-1252, and
		// every later reader (sync, media servers) expects UTF-8.
		content = subtitleBytesToUtf8(content);

		// Some SRT uploads still carry the ASS fields of the track they came
		// from ("0,Default,,0,0,0,,Text"), which players show on screen.
		if (detectedFormat === 'srt' || detectedFormat === 'vtt') {
			const cleaned = stripLeakedAssFields(content.toString('utf-8'));
			if (cleaned.stripped > 0) {
				logger.info(
					{ provider: result.providerName, lines: cleaned.stripped },
					'Removed leaked ASS fields from subtitle text'
				);
				content = Buffer.from(cleaned.text, 'utf-8');
			}
		}

		// Canonicalize through the server boundary: unknown provider language
		// values become `und`, never an invented or raw non-canonical tag.
		const normalizedLanguage = normalizeLanguageTag(result.language);

		// Generate filename using the detected extension (never a hardcoded srt).
		const subtitleFileName = this.generateFileName(
			options.videoFileName,
			normalizedLanguage,
			result.isForced,
			result.isHearingImpaired,
			detectedFormat
		);

		// Ensure directory exists
		await ensureMediaDirectory(options.mediaPath);

		const finalPath = await resolveDestructivePathWithinBase(options.mediaPath, subtitleFileName);
		if (!finalPath) {
			throw new Error('Refusing destructive subtitle operation on a symlink or outside path');
		}
		const tempPath = siblingTempPath(finalPath);

		// Check for existing subtitle to upgrade/replace.
		const existingSubtitle = await this.findExistingSubtitle(
			options.movieId,
			options.episodeId,
			normalizedLanguage,
			result.isForced,
			result.isHearingImpaired,
			options.movieFileId
		);

		const oldPathCandidate = existingSubtitle
			? await resolveStoredSubtitlePath(existingSubtitle)
			: null;
		const oldPath = oldPathCandidate
			? await resolveDestructivePathWithinBase(options.mediaPath, oldPathCandidate)
			: null;
		const oldFileExists = oldPath ? existsSync(oldPath) : false;

		// An untracked sidecar already occupying the deterministic final path is
		// the only copy we know of - preserve it via backup instead of blindly
		// overwriting (and never unlink it on a DB failure).
		const untrackedFileAtFinalPath = !existingSubtitle && existsSync(finalPath);

		// An AI translation only ever replaces another AI translation.
		if (result.origin === 'ai_translation') {
			if (existingSubtitle && existingSubtitle.origin !== 'ai_translation') {
				throw new SubtitleTranslationSupersededError(
					'A subtitle for this language already exists and did not come from AI'
				);
			}
			if (untrackedFileAtFinalPath) {
				throw new SubtitleTranslationSupersededError(
					`An untracked subtitle file already exists at ${subtitleFileName}`
				);
			}
		}

		// Preserve the old file when the new sidecar would overwrite the same path,
		// so a DB failure can restore it.
		let backupPath: string | null = null;
		try {
			if (oldFileExists && oldPath === finalPath) {
				const candidateBackup = `${finalPath}.${randomUUID()}.bak`;
				const safeOldPath = await resolveDestructivePathWithinBase(
					dirname(oldPath),
					basename(oldPath)
				);
				const safeBackupPath = await resolveDestructivePathWithinBase(
					dirname(candidateBackup),
					basename(candidateBackup)
				);
				if (!safeOldPath || !safeBackupPath) {
					throw new Error('Refusing to move a symlinked subtitle file');
				}
				// Only record the backup once the rename actually succeeded, so a
				// failed backup never causes the original file to be removed.
				await rename(safeOldPath, safeBackupPath);
				backupPath = safeBackupPath;
			} else if (untrackedFileAtFinalPath) {
				const candidateBackup = `${finalPath}.${randomUUID()}.bak`;
				await rename(finalPath, candidateBackup);
				backupPath = candidateBackup;
			}

			// Atomic placement: write the payload to a temp file in the target
			// directory first, then rename it into its final name.
			try {
				await writeFile(tempPath, content);
				await rename(tempPath, finalPath);
				await applyMediaFileMode(finalPath);
			} catch (writeError) {
				await this.safeUnlink(tempPath);
				throw writeError;
			}
		} catch (fileError) {
			// Restore the previous file state where possible.
			if (backupPath) {
				await this.safeUnlink(finalPath);
				await this.safeRename(backupPath, finalPath);
			}
			throw new Error(
				`Failed to write subtitle file "${subtitleFileName}": ${
					fileError instanceof Error ? fileError.message : String(fileError)
				}`,
				{ cause: fileError }
			);
		}

		const subtitleId = randomUUID();
		const wasUpgrade = Boolean(existingSubtitle);
		const replacedSubtitleId = existingSubtitle?.id;

		// Row swap + history are one transaction. The file is already in place;
		// if the transaction fails we roll the file back to its previous state.
		try {
			db.transaction((tx) => {
				// Re-check the unique identity inside the transaction. A concurrent
				// trigger (import hook + scheduled task, double-click "Search now")
				// may have committed the same identity between the pre-check above
				// and this write; replace its row instead of failing the insert.
				const identityRows = tx
					.select({ id: subtitles.id })
					.from(subtitles)
					.where(
						and(
							options.movieId ? eq(subtitles.movieId, options.movieId) : isNull(subtitles.movieId),
							options.episodeId
								? eq(subtitles.episodeId, options.episodeId)
								: isNull(subtitles.episodeId),
							eq(subtitles.language, normalizedLanguage),
							eq(subtitles.isForced, result.isForced),
							eq(subtitles.isHearingImpaired, result.isHearingImpaired),
							eq(subtitles.relativePath, subtitleFileName)
						)
					)
					.all();

				if (existingSubtitle) {
					tx.delete(subtitles).where(eq(subtitles.id, existingSubtitle.id)).run();
				}
				for (const duplicate of identityRows) {
					if (duplicate.id !== existingSubtitle?.id) {
						tx.delete(subtitles).where(eq(subtitles.id, duplicate.id)).run();
					}
				}

				tx.insert(subtitles)
					.values({
						id: subtitleId,
						movieId: options.movieId,
						episodeId: options.episodeId,
						movieFileId: options.movieFileId ?? null,
						relativePath: subtitleFileName,
						language: normalizedLanguage,
						isForced: result.isForced,
						isHearingImpaired: result.isHearingImpaired,
						format: detectedFormat,
						providerId: result.providerId,
						providerSubtitleId: result.providerSubtitleId,
						matchScore: result.matchScore,
						isHashMatch: result.isHashMatch,
						size: content.length,
						origin: result.origin,
						sourceSubtitleId: result.translation?.sourceSubtitleId ?? null,
						translationJobId: result.translation?.jobId ?? null,
						// A translation keeps its source's timing.
						wasSynced: result.translation?.wasSynced ?? false,
						syncOffset: result.translation?.syncOffset ?? 0
					})
					.run();

				tx.insert(subtitleHistory)
					.values({
						movieId: options.movieId,
						episodeId: options.episodeId,
						action:
							result.origin === 'embedded'
								? 'extracted'
								: result.origin === 'ai_translation'
									? 'translated'
									: wasUpgrade
										? 'upgraded'
										: 'downloaded',
						language: normalizedLanguage,
						providerId: result.providerId,
						providerName: result.providerName,
						providerSubtitleId: result.providerSubtitleId,
						matchScore: result.matchScore,
						wasHashMatch: result.isHashMatch,
						replacedSubtitleId
					})
					.run();
			});
		} catch (dbError) {
			// Never blind-unlink a path another writer may own. Restore our backup
			// when we took one; otherwise only remove the file if no committed row
			// references this exact owner+path.
			if (backupPath) {
				await this.safeUnlink(finalPath);
				await this.safeRename(backupPath, finalPath);
			} else if (
				!(await this.hasCommittedRowForPath(options.movieId, options.episodeId, subtitleFileName))
			) {
				await this.safeUnlink(finalPath);
			}
			throw dbError;
		}

		// Commit succeeded: drop the backup and unlink a superseded old file.
		if (backupPath) {
			await this.safeUnlink(backupPath);
		}
		if (oldFileExists && oldPath && oldPath !== finalPath) {
			try {
				const safeOldPath = await resolveDestructivePathWithinBase(
					dirname(oldPath),
					basename(oldPath)
				);
				if (safeOldPath) await unlink(safeOldPath);
			} catch (error) {
				logger.warn(
					{ path: oldPath, error: error instanceof Error ? error.message : String(error) },
					'Failed to remove replaced subtitle file'
				);
			}
		}

		logger.debug(
			{
				path: finalPath,
				size: content.length,
				format: detectedFormat
			},
			'Saved subtitle file'
		);

		logger.info(
			{
				subtitleId,
				provider: result.providerName,
				language: normalizedLanguage,
				format: detectedFormat,
				wasUpgrade
			},
			result.origin === 'embedded'
				? 'Subtitle extracted from an embedded track'
				: result.origin === 'ai_translation'
					? 'AI subtitle translation saved'
					: 'Subtitle downloaded'
		);

		// Media servers need to drop the stale sidecar and pick up the new one.
		const notifier = getMediaBrowserNotifier();
		if (wasUpgrade) {
			if (oldPath && oldPath !== finalPath) {
				notifier.queueUpdate(oldPath, 'Deleted', 'upgrade');
			}
			notifier.queueUpdate(finalPath, 'Modified', 'upgrade');
		} else {
			notifier.queueUpdate(finalPath, 'Created', 'import');
		}

		// A track muxed into the video is already timed against it, and a
		// translation is timed like its source.
		const syncResult =
			result.origin === 'embedded' || result.origin === 'ai_translation'
				? { success: false, offsetMs: null }
				: await this.autoSyncSubtitle(
						subtitleId,
						result.isForced,
						options.disableAutoSync ?? false
					);

		return {
			subtitleId,
			path: finalPath,
			language: normalizedLanguage,
			format: detectedFormat,
			wasSynced: syncResult.success,
			syncOffset: syncResult.success ? syncResult.offsetMs : null,
			wasUpgrade,
			replacedSubtitleId
		};
	}

	private async autoSyncSubtitle(
		subtitleId: string,
		isForced: boolean,
		disableAutoSync: boolean
	): Promise<{ success: boolean; offsetMs: number | null }> {
		if (disableAutoSync) {
			logger.debug({ subtitleId }, 'Skipping automatic subtitle sync for Streamer profile media');
			return { success: false, offsetMs: null };
		}

		if (isForced) {
			logger.debug({ subtitleId }, 'Skipping automatic subtitle sync for forced subtitle');
			return { success: false, offsetMs: null };
		}

		const syncResult = await getSubtitleSyncService().syncSubtitle(subtitleId);

		if (syncResult.success) {
			logger.debug(
				{ subtitleId, offsetMs: syncResult.offsetMs },
				'Automatically synced subtitle after download'
			);
			return { success: true, offsetMs: syncResult.offsetMs };
		}

		logger.warn(
			{ subtitleId, error: syncResult.error },
			'Automatic subtitle sync failed after download'
		);

		return { success: false, offsetMs: null };
	}

	/**
	 * Generate subtitle filename following naming convention
	 * Format: {VideoName}.{lang}.{flags}.{ext}
	 *
	 * `format` must be a content-detected concrete format.
	 */
	private generateFileName(
		videoFileName: string,
		language: string,
		isForced: boolean,
		isHi: boolean,
		format: Exclude<SubtitleFormat, 'unknown'>
	): string {
		const videoBaseName = basename(videoFileName, extname(videoFileName));
		// Detected format is authoritative; callers reject 'unknown' before this.
		const ext = format;

		let flags = '';
		if (isForced) flags += '.forced';
		if (isHi) flags += '.hi';

		return `${videoBaseName}.${language}${flags}.${ext}`;
	}

	/**
	 * Extract the matching subtitle entry from a ZIP archive.
	 *
	 * Selection order (see `selectSubtitleZipEntry`): exact language tag, then
	 * episode/release name, then forced/HI tags, ties broken deterministically by
	 * entry name. Ambiguous archives are logged with the candidates considered.
	 */
	private extractSubtitleFromZip(
		zipContent: Buffer,
		result: SubtitleSearchResult,
		options: { videoFileName: string; season?: number; episodeNumbers?: number[] }
	): Buffer {
		let zip: AdmZip;
		try {
			zip = new AdmZip(zipContent);
		} catch (error) {
			throw new Error(
				`Failed to read subtitle zip archive: ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error }
			);
		}

		const entries = zip.getEntries();
		if (entries.length > MAX_SUBTITLE_ARCHIVE_ENTRIES) {
			throw new Error(
				`Subtitle zip archive has too many entries (${entries.length} > ${MAX_SUBTITLE_ARCHIVE_ENTRIES})`
			);
		}
		const totalUncompressed = entries.reduce((sum, entry) => sum + (entry.header?.size ?? 0), 0);
		if (totalUncompressed > MAX_SUBTITLE_UNCOMPRESSED_BYTES) {
			throw new Error(
				`Subtitle zip archive expands to ${Math.round(
					totalUncompressed / (1024 * 1024)
				)} MB, above the ${Math.round(MAX_SUBTITLE_UNCOMPRESSED_BYTES / (1024 * 1024))} MB cap`
			);
		}

		return this.selectArchiveEntry('zip', entries, result, options);
	}

	/**
	 * Extract the matching subtitle entry from a RAR archive (SubSource serves
	 * some subtitles as RAR). Same caps and selection order as a ZIP.
	 */
	private async extractSubtitleFromRar(
		rarContent: Buffer,
		result: SubtitleSearchResult,
		options: { videoFileName: string; season?: number; episodeNumbers?: number[] }
	): Promise<Buffer> {
		let entries: ZipEntryLike[];
		try {
			entries = await readRarEntries(rarContent, {
				maxEntries: MAX_SUBTITLE_ARCHIVE_ENTRIES,
				maxUncompressedBytes: MAX_SUBTITLE_UNCOMPRESSED_BYTES
			});
		} catch (error) {
			throw new Error(
				`Failed to read subtitle rar archive: ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error }
			);
		}
		if (entries.length === 0) {
			throw new Error('No subtitle file found in rar archive');
		}

		return this.selectArchiveEntry('rar', entries, result, options);
	}

	/** Pick the archive entry for this result (`selectSubtitleZipEntry`) and log the choice. */
	private selectArchiveEntry(
		kind: 'zip' | 'rar',
		entries: ZipEntryLike[],
		result: SubtitleSearchResult,
		options: { videoFileName: string; season?: number; episodeNumbers?: number[] }
	): Buffer {
		const selection = selectSubtitleZipEntry(entries, {
			language: result.language,
			isForced: result.isForced,
			isHearingImpaired: result.isHearingImpaired,
			videoFileName: options.videoFileName,
			releaseName: result.releaseName,
			fileName: result.fileName,
			season: options.season,
			episodes: options.episodeNumbers
		});

		if (selection.ambiguous) {
			logger.warn(
				{
					provider: result.providerName,
					language: result.language,
					videoFileName: options.videoFileName,
					chosen: selection.entry.entryName,
					candidates: selection.candidates
				},
				`Ambiguous subtitle ${kind} archive; selected an entry deterministically`
			);
		} else {
			logger.debug(
				{ chosen: selection.entry.entryName, candidateCount: selection.candidates.length },
				`Selected subtitle entry from ${kind} archive`
			);
		}

		return selection.entry.getData();
	}

	/** Best-effort unlink that never throws. */
	private async safeUnlink(path: string): Promise<void> {
		try {
			const safePath = await resolveDestructivePathWithinBase(dirname(path), basename(path));
			if (safePath) await unlink(safePath);
		} catch {
			// Already gone or never created.
		}
	}

	/** Whether a committed subtitle row references this owner + stored path. */
	private async hasCommittedRowForPath(
		movieId: string | undefined,
		episodeId: string | undefined,
		relativePath: string
	): Promise<boolean> {
		const conditions = [eq(subtitles.relativePath, relativePath)];
		if (movieId) conditions.push(eq(subtitles.movieId, movieId));
		if (episodeId) conditions.push(eq(subtitles.episodeId, episodeId));

		const rows = await db
			.select({ id: subtitles.id })
			.from(subtitles)
			.where(and(...conditions))
			.limit(1);
		return rows.length > 0;
	}

	/** Best-effort rename used for rollback; never throws. */
	private async safeRename(from: string, to: string): Promise<void> {
		try {
			const safeFrom = await resolveDestructivePathWithinBase(dirname(from), basename(from));
			const safeTo = await resolveDestructivePathWithinBase(dirname(to), basename(to));
			if (!safeFrom || !safeTo) throw new Error('Refusing to rename a symlinked subtitle file');
			await rename(safeFrom, safeTo);
		} catch (error) {
			logger.error(
				{ from, to, error: error instanceof Error ? error.message : String(error) },
				'Failed to restore subtitle file during rollback'
			);
		}
	}

	/**
	 * Find existing subtitle with same language/flags.
	 *
	 * When movieFileId is provided, the search is scoped to subtitles linked to
	 * that specific movie file so that subtitles for different quality tiers
	 * (e.g. 2160p vs 1080p) do not clobber each other.
	 *
	 * When the movie has more than one file and the request carried no
	 * movieFileId, matching is deliberately skipped: an unscoped replace could
	 * clobber the wrong quality tier, so a new row is inserted instead.
	 */
	private async findExistingSubtitle(
		movieId: string | undefined,
		episodeId: string | undefined,
		language: string,
		isForced: boolean,
		isHi: boolean,
		movieFileId?: string | null
	): Promise<typeof subtitles.$inferSelect | null> {
		if (movieId && !movieFileId) {
			const movieFilesForMovie = await db
				.select({ id: movieFiles.id })
				.from(movieFiles)
				.where(eq(movieFiles.movieId, movieId));
			if (movieFilesForMovie.length > 1) {
				logger.debug(
					{ movieId },
					'Movie has multiple files and no movieFileId was supplied; not replacing an existing subtitle'
				);
				return null;
			}
		}

		const normalizedLanguage = normalizeLanguageTag(language);
		const languageValues =
			normalizedLanguage === language ? [language] : [language, normalizedLanguage];

		const conditions = [
			inArray(subtitles.language, languageValues),
			eq(subtitles.isForced, isForced),
			eq(subtitles.isHearingImpaired, isHi)
		];

		if (movieId) {
			conditions.push(eq(subtitles.movieId, movieId));
		}
		if (episodeId) {
			conditions.push(eq(subtitles.episodeId, episodeId));
		}
		if (movieFileId) {
			conditions.push(eq(subtitles.movieFileId, movieFileId));
		}

		const existing = await db
			.select()
			.from(subtitles)
			.where(and(...conditions))
			.limit(1);

		return existing[0] || null;
	}
}

/**
 * Get the singleton SubtitleDownloadService
 */
export function getSubtitleDownloadService(): SubtitleDownloadService {
	return SubtitleDownloadService.getInstance();
}

/**
 * File Transfer Service
 *
 * Handles moving/copying/hardlinking files from download location to library.
 * Always prefers hardlinks to save disk space and preserve source files.
 *
 * Transfer Strategy:
 * - ImportMode.Auto: Always try hardlink first (with copy fallback), then delete source if canMoveFiles=true
 * - ImportMode.Copy: Always copy (for cross-device or read-only sources)
 * - ImportMode.Move: Always move (for explicit move requests)
 * - ImportMode.HardlinkOrCopy: Hardlink with copy fallback, never delete source
 */

import {
	link,
	stat,
	statfs,
	readdir,
	unlink,
	rmdir,
	rename,
	lstat,
	readlink,
	realpath,
	symlink,
	open,
	chmod
} from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { ensureMediaDirectory } from '#lib/server/filesystem/mkdir-helpers.js';
import { isDownloadSourceAllowed } from '#lib/server/filesystem/path-guard.js';
import { createReadStream, createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { join, dirname, basename, extname, resolve } from 'path';
import { createChildLogger } from '#lib/logging/index.js';
import {
	VIDEO_EXTENSIONS,
	isVideoFile as isBaseVideoFile,
	DANGEROUS_EXTENSIONS,
	EXECUTABLE_EXTENSIONS
} from '#lib/config/constants.js';
import { RECYCLE_BIN_FOLDER, recordRecycled } from '#lib/server/filesystem/recycle-bin.js';

const logger = createChildLogger({ logDomain: 'imports' as const });

/**
 * Copy a file without preserving the source mode bits. Node's built-in
 * copyFile performs an implicit fchmod on the destination after the data copy,
 * which fails with EPERM on filesystems without per-file permission bits
 * (exfat, FAT). A plain stream copy never chmods, so it succeeds everywhere;
 * permission handling is owned by applyFilePermissions where requested.
 */
async function copyFileNoChmod(source: string, dest: string): Promise<void> {
	await pipeline(createReadStream(source), createWriteStream(dest));
}

/** Filesystems cap one path component at 255 bytes (ENAMETOOLONG beyond). */
const MAX_NAME_BYTES = 255;

/**
 * Where a new destination file is written before it replaces `dest`: the same
 * directory, so the final rename never crosses a filesystem, under a dot name
 * the library watcher ignores and an extension no scanner treats as video.
 * The prefix and suffix add 28 bytes, so a long destination name is cut to
 * keep the partial name itself within the filesystem limit: a destination
 * that is valid must never fail just because of its temporary name.
 */
export function partialPathFor(dest: string): string {
	const suffix = `.${randomUUID().slice(0, 8)}.cinephage-partial`;
	const room = MAX_NAME_BYTES - Buffer.byteLength(`.${suffix}`, 'utf8');
	let name = basename(dest);
	if (Buffer.byteLength(name, 'utf8') > room) {
		let bytes = 0;
		let cut = '';
		for (const char of name) {
			const size = Buffer.byteLength(char, 'utf8');
			if (bytes + size > room) break;
			bytes += size;
			cut += char;
		}
		name = cut;
	}
	return join(dirname(dest), `.${name}${suffix}`);
}

/** Best-effort removal of a partial file left by a failed transfer. */
async function removePartial(partialPath: string | null): Promise<void> {
	if (!partialPath) return;
	try {
		await unlink(partialPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			logger.warn(
				{ path: partialPath, error: (error as Error).message },
				'[FileTransfer] Could not remove partial file'
			);
		}
	}
}

/**
 * Copy `source` to `partialPath`, flush it to disk and check its size, so only
 * a complete file is ever renamed over the destination.
 */
async function copyToPartial(
	source: string,
	partialPath: string,
	expectedBytes: number
): Promise<void> {
	await copyFileNoChmod(source, partialPath);
	const handle = await open(partialPath, 'r');
	try {
		await handle.sync();
		const { size } = await handle.stat();
		if (size !== expectedBytes) {
			throw new Error(
				`Copy is incomplete: wrote ${size} of ${expectedBytes} bytes to ${partialPath}`
			);
		}
	} finally {
		await handle.close();
	}
}

/**
 * Whether `dest` already is `source`: same device and inode. That covers the
 * same path, the same file reached through another path, and a case-only
 * rename on a case-insensitive filesystem. A symlink at `dest` is not
 * followed - it is its own entry and may be replaced.
 *
 * When this is true nothing may be deleted: removing `dest`, or the source
 * after "transferring" it, would remove the only copy.
 */
async function isSameFile(source: string, dest: string): Promise<boolean> {
	try {
		const [src, dst] = await Promise.all([stat(source), lstat(dest)]);
		return !dst.isSymbolicLink() && src.dev === dst.dev && src.ino === dst.ino;
	} catch {
		return false;
	}
}

/**
 * Transfer mode for files (low-level operation)
 * Follows Radarr's TransferMode enum pattern
 */
export type TransferMode = 'hardlink' | 'copy' | 'move' | 'symlink' | 'skip-duplicate';

/**
 * Import mode for deciding how to transfer files (high-level intent)
 * Follows Radarr's ImportMode enum pattern
 *
 * @see Radarr: NzbDrone.Core/MediaFiles/MovieImport/ImportMode.cs
 */
export enum ImportMode {
	/**
	 * Auto-detect: Always try hardlink first (with copy fallback).
	 * If canMoveFiles=true, delete source after successful transfer.
	 * This is the recommended default for all imports.
	 */
	Auto = 'auto',

	/**
	 * Always move the file (rename or copy+delete)
	 * Only use when explicitly requested
	 */
	Move = 'move',

	/**
	 * Always copy (keep source intact)
	 * Use for read-only sources or when explicitly requested
	 */
	Copy = 'copy',

	/**
	 * Try hardlink first, fall back to copy, never delete source
	 * Use when you explicitly want to preserve source files
	 */
	HardlinkOrCopy = 'hardlinkOrCopy',

	/**
	 * Create a symlink in the library pointing at the source file.
	 * The source is never moved or deleted. If the source is itself a
	 * symlink, the library link resolves to the real target via realpath
	 * to avoid fragile chains.
	 */
	Symlink = 'symlink'
}

/**
 * Result of a file transfer operation
 */
export interface TransferResult {
	success: boolean;
	sourcePath: string;
	destPath: string;
	mode: TransferMode;
	error?: string;
	sizeBytes?: number;
}

/**
 * Options for file transfer with import mode support
 */
export interface TransferOptions {
	/** Import mode to use (default: Auto) */
	importMode?: ImportMode;
	/** Whether source can be moved (false = seeding torrent) */
	canMoveFiles?: boolean;
	/** Whether to preserve symlinks instead of copying target */
	preserveSymlinks?: boolean;
	/** Try hardlink before falling back to copy (default: true). Set false to always copy. */
	preferHardlink?: boolean;
	/**
	 * How the destination should be left permission-wise. Resolved from the
	 * source before the transfer and applied after it, here, so no caller can
	 * read the source after a move has deleted it.
	 */
	permissions?: { preservePermissions: boolean; chmodFile: string };
}

/**
 * Check if two paths are on the same filesystem (for hardlink compatibility)
 */
async function isSameFilesystem(path1: string, path2: string): Promise<boolean> {
	try {
		const stat1 = await stat(path1);
		const stat2 = await stat(dirname(path2)); // Check dest directory

		// Compare device IDs
		return stat1.dev === stat2.dev;
	} catch {
		return false;
	}
}

/**
 * Ensure a media directory exists, creating it (and any missing parents)
 * with traversable permissions. See `ensureMediaDirectory` for why this
 * can't just be a plain `mkdir`.
 */
export async function ensureDirectory(dirPath: string): Promise<void> {
	await ensureMediaDirectory(dirPath);
}

/**
 * Check if a file exists
 */
export async function fileExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Get file size in bytes
 */
export async function getFileSize(filePath: string): Promise<number> {
	const stats = await stat(filePath);
	return stats.size;
}

/**
 * Check if a path is a symbolic link
 */
export async function isSymlink(filePath: string): Promise<boolean> {
	try {
		const stats = await lstat(filePath);
		return stats.isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Transfer a single file using hardlink (preferred), symlink preservation, or copy
 *
 * @param source - Source file path
 * @param dest - Destination file path
 * @param preferHardlink - Whether to try hardlink first (default: true)
 * @param preserveSymlinks - Whether to preserve symlinks instead of copying content (default: false)
 * @returns Transfer result
 */
export async function transferFile(
	source: string,
	dest: string,
	preferHardlink = true,
	preserveSymlinks = false
): Promise<TransferResult> {
	// The new file is built under a temporary name and renamed over `dest` in
	// one step, so an existing destination is replaced only by a complete file:
	// a failure (no space, no permission, crash) leaves the old file in place.
	let partialPath: string | null = null;
	try {
		// Ensure destination directory exists
		await ensureDirectory(dirname(dest));

		if (await isSameFile(source, dest)) {
			logger.info({ source, dest }, 'Destination already is the source file, nothing to transfer');
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'skip-duplicate',
				sizeBytes: await getFileSize(source)
			};
		}

		if (await fileExists(dest)) {
			logger.warn({ dest }, 'Destination file already exists, will replace it');
		}
		partialPath = partialPathFor(dest);

		// Check if source is a symlink and preservation is enabled
		if (preserveSymlinks && (await isSymlink(source))) {
			const linkTarget = await readlink(source);
			await symlink(linkTarget, partialPath);
			await rename(partialPath, dest);

			// Get size from the actual target for reporting (stat follows symlinks)
			const sizeBytes = await getFileSize(source);

			logger.debug({ source, dest, target: linkTarget }, 'Symlink preserved');

			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'symlink',
				sizeBytes
			};
		}

		// Get file size
		const sizeBytes = await getFileSize(source);

		// Try hardlink first if preferred
		if (preferHardlink) {
			const sameFs = await isSameFilesystem(source, dest);

			if (sameFs) {
				let linked = false;
				try {
					await link(source, partialPath);
					linked = true;
				} catch (error) {
					const err = error as NodeJS.ErrnoException;
					// isSameFilesystem()'s st_dev comparison can't see pool/disk
					// boundaries on FUSE-backed setups (e.g. Unraid mergerfs), so
					// link() can still throw EXDEV here even though the same-fs
					// check passed. Falling back to copy silently doubles disk
					// usage for the file's size, so this must be visible at the
					// default log floor (Issue #597), not buried at debug.
					logger.warn(
						{
							code: err.code,
							error: err.message,
							sourceDir: dirname(source),
							destDir: dirname(dest),
							sizeBytes
						},
						'Hardlink failed, falling back to copy (this duplicates disk usage for the file)'
					);
				}
				if (linked) {
					await rename(partialPath, dest);
					logger.debug({ source, dest }, 'File hardlinked successfully');

					return {
						success: true,
						sourcePath: source,
						destPath: dest,
						mode: 'hardlink',
						sizeBytes
					};
				}
			} else {
				logger.info(
					{
						source: basename(source),
						dest: basename(dest)
					},
					'Hardlink not possible (source and destination on different filesystems), falling back to copy'
				);
			}
		}

		// Fall back to copy
		await copyToPartial(source, partialPath, sizeBytes);
		await rename(partialPath, dest);
		logger.debug({ source, dest }, 'File copied successfully');

		return {
			success: true,
			sourcePath: source,
			destPath: dest,
			mode: 'copy',
			sizeBytes
		};
	} catch (error) {
		await removePartial(partialPath);
		const err = error as Error;
		logger.error(
			{
				source,
				dest,
				error: err.message
			},
			'File transfer failed'
		);

		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: preferHardlink ? 'hardlink' : 'copy',
			error: err.message
		};
	}
}

/**
 * Move a file (rename if same filesystem, copy+delete if different).
 *
 * Safety guarantees:
 * - Returns success immediately (no-op) when source and destination resolve
 *   to the same absolute path.
 * - Refuses to move a file when the destination is a child of the source
 *   (prevents recursive/degenerate moves that lose data).
 * - Verifies the source file exists BEFORE touching the destination, so a
 *   missing source fails cleanly without collateral damage.
 * - Only unlinks the destination when it is definitely a different file.
 */
export async function moveFile(source: string, dest: string): Promise<TransferResult> {
	try {
		const resolvedSource = resolve(source);
		const resolvedDest = resolve(dest);

		// No-op: source and destination are the same file.
		if (resolvedSource === resolvedDest) {
			let sizeBytes: number | undefined;
			try {
				sizeBytes = await getFileSize(resolvedSource);
			} catch {
				return {
					success: false,
					sourcePath: source,
					destPath: dest,
					mode: 'move',
					error: `Source and destination are the same path, but the file does not exist: ${resolvedSource}`
				};
			}
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		}

		// Parent-path collision: refuse to move a file into one of its own
		// descendant directories.  Pattern: Radarr's DiskTransferService.
		const sourceDir = resolvedSource.endsWith('/') ? resolvedSource.slice(0, -1) : resolvedSource;
		if (resolvedDest.startsWith(sourceDir + '/') || resolvedDest.startsWith(sourceDir + '\\')) {
			return {
				success: false,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				error: `Destination is a child of the source path: ${resolvedDest}`
			};
		}

		// Verify source exists BEFORE touching destination.
		let sizeBytes: number | undefined;
		try {
			sizeBytes = await getFileSize(resolvedSource);
		} catch (error) {
			return {
				success: false,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				error: `Source file not found: ${(error as Error).message}`
			};
		}

		await ensureDirectory(dirname(dest));

		// rename() replaces an existing destination atomically, so it is never
		// deleted up front. When `dest` already is the source (a case-only
		// rename on a case-insensitive filesystem, or another path to the same
		// file), rename() is the only safe operation: deleting either name would
		// delete the file.
		const sameFile = await isSameFile(resolvedSource, resolvedDest);

		// Try rename first (fast if same filesystem).
		try {
			await rename(source, dest);
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		} catch (renameError) {
			if (sameFile) throw renameError;
		}

		// Cross-device move - copy beside the destination, swap it in, then
		// delete the source. A failed copy leaves both the source and any
		// existing destination untouched.
		const partialPath = partialPathFor(dest);
		try {
			await copyToPartial(source, partialPath, sizeBytes);
			await rename(partialPath, dest);
		} catch (copyError) {
			await removePartial(partialPath);
			throw copyError;
		}
		await unlink(source);

		return {
			success: true,
			sourcePath: source,
			destPath: dest,
			mode: 'move',
			sizeBytes
		};
	} catch (error) {
		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: 'move',
			error: (error as Error).message
		};
	}
}

/**
 * Creates a symlink at `dest` pointing to `source`. If `source` is itself a
 * symlink, `realpath` is used to resolve the full chain so the library link
 * points at the real file rather than creating a fragile chain through the
 * download folder.
 */
export async function createSymlinkImport(source: string, dest: string): Promise<TransferResult> {
	let partialPath: string | null = null;
	try {
		await ensureDirectory(dirname(dest));

		if (await isSameFile(source, dest)) {
			// `dest` is the source itself: linking it to itself would replace the
			// file with a link to nothing.
			return {
				success: false,
				sourcePath: source,
				destPath: dest,
				mode: 'symlink',
				error: `Source and destination are the same file: ${dest}`
			};
		}

		// Resolve any symlink chain so the library link is as stable as possible
		let linkTarget = source;
		if (await isSymlink(source)) {
			try {
				linkTarget = await realpath(source);
			} catch {
				// Broken or inaccessible symlink - fall back to the source path directly
				linkTarget = source;
			}
		}

		// Built under a temporary name and renamed over `dest`, which replaces an
		// existing file or (dangling) link in one step instead of deleting it first.
		partialPath = partialPathFor(dest);
		await symlink(linkTarget, partialPath);
		await rename(partialPath, dest);

		let sizeBytes: number | undefined;
		try {
			sizeBytes = await getFileSize(source);
		} catch {
			// non-fatal
		}

		logger.debug({ source, dest, linkTarget }, '[FileTransfer] Symlink import created');

		return { success: true, sourcePath: source, destPath: dest, mode: 'symlink', sizeBytes };
	} catch (error) {
		await removePartial(partialPath);
		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: 'symlink',
			error: (error as Error).message
		};
	}
}

/**
 * Transfer a file using ImportMode to determine the transfer strategy.
 * Follows Radarr's pattern for handling seeding torrents vs usenet.
 *
 * @param source - Source file path
 * @param dest - Destination file path
 * @param options - Transfer options including ImportMode and canMoveFiles
 * @returns Transfer result
 */
export async function transferFileWithMode(
	source: string,
	dest: string,
	options: TransferOptions = {}
): Promise<TransferResult> {
	const {
		importMode = ImportMode.Auto,
		canMoveFiles = true,
		preserveSymlinks = false,
		preferHardlink = true
	} = options;

	// Resolved while the source still exists: the move paths below delete it.
	const permissionMode = options.permissions
		? await resolvePermissionMode(source, options.permissions)
		: null;

	// Determine effective transfer mode based on ImportMode
	let effectiveMode: ImportMode;
	let deleteSourceAfter = false;

	switch (importMode) {
		case ImportMode.Auto:
			// Always use hardlink/copy first (hardlink is instant and space-efficient)
			// If canMoveFiles=true, we'll delete source after successful transfer
			effectiveMode = ImportMode.HardlinkOrCopy;
			deleteSourceAfter = canMoveFiles;
			logger.debug(
				{
					canMoveFiles,
					deleteSourceAfter,
					source: basename(source)
				},
				'Auto import mode: hardlink first, delete source after'
			);
			break;

		case ImportMode.Move:
		case ImportMode.Copy:
		case ImportMode.HardlinkOrCopy:
		case ImportMode.Symlink:
			effectiveMode = importMode;
			break;

		default:
			effectiveMode = ImportMode.HardlinkOrCopy;
	}

	// Execute based on effective mode
	let result: TransferResult;

	switch (effectiveMode) {
		case ImportMode.Move:
			result = await moveFile(source, dest);
			break;

		case ImportMode.Copy:
			result = await transferFile(source, dest, false, preserveSymlinks);
			break;

		case ImportMode.Symlink:
			result = await createSymlinkImport(source, dest);
			break;

		case ImportMode.HardlinkOrCopy:
		default:
			result = await transferFile(source, dest, preferHardlink, preserveSymlinks);
			break;
	}
	// Read now: deleting the source below rewrites result.mode to 'move'.
	const hardlinked = result.success && result.mode === 'hardlink';

	// If transfer succeeded and we should delete source, do it now. Not when
	// the destination already was the source: that would delete the only copy.
	if (result.success && deleteSourceAfter && result.mode !== 'skip-duplicate') {
		try {
			await unlink(source);
			logger.debug(
				{
					source: basename(source)
				},
				'Source file deleted after successful hardlink/copy'
			);
			// Update mode to reflect the full operation
			result.mode = 'move';
		} catch (error) {
			// Non-fatal: file is already in library, source deletion is just cleanup
			logger.warn(
				{
					source,
					error: (error as Error).message
				},
				'Failed to delete source after transfer (non-fatal)'
			);
		}
	}

	// The transfer owns the destination's final mode: a copy lands at the
	// process umask (0600 in the container) and a move inherits whatever the
	// source had, so normalizing here is the only place that sees both.
	// A hardlink is the download client's own file (same inode), so its mode is
	// the client's policy (e.g. 660 for a shared media group) and a chmod would
	// change the seeding file too - usually failing anyway, since the importer
	// does not own it. It is only fixed when nobody but its owner could read it.
	if (result.success && permissionMode !== null && result.mode !== 'symlink') {
		if (hardlinked) {
			await applyHardlinkFileMode(dest, permissionMode);
		} else {
			await applyFileMode(dest, permissionMode);
		}
	}

	return result;
}

/**
 * Options for batch transfer
 */
export interface BatchTransferOptions {
	/** Prefer hardlinks over copies */
	preferHardlink?: boolean;
	/** File extensions to transfer (e.g., ['.mkv', '.mp4']) */
	extensions?: string[];
	/** Preserve folder structure relative to source root */
	preserveStructure?: boolean;
}

/**
 * Batch transfer result
 */
export interface BatchTransferResult {
	success: boolean;
	totalFiles: number;
	successfulFiles: number;
	failedFiles: number;
	totalBytes: number;
	hardlinkedCount: number;
	copiedCount: number;
	results: TransferResult[];
	errors: string[];
}

/**
 * Transfer all matching files from a directory
 */
export async function transferDirectory(
	sourceDir: string,
	destDir: string,
	options: BatchTransferOptions = {}
): Promise<BatchTransferResult> {
	const { preferHardlink = true, extensions, preserveStructure = true } = options;

	const result: BatchTransferResult = {
		success: true,
		totalFiles: 0,
		successfulFiles: 0,
		failedFiles: 0,
		totalBytes: 0,
		hardlinkedCount: 0,
		copiedCount: 0,
		results: [],
		errors: []
	};

	try {
		const files = await findFilesRecursive(sourceDir, extensions);
		result.totalFiles = files.length;

		for (const file of files) {
			// Calculate destination path
			let destPath: string;
			if (preserveStructure) {
				const relativePath = file.slice(sourceDir.length).replace(/^\/+/, '');
				destPath = join(destDir, relativePath);
			} else {
				destPath = join(destDir, basename(file));
			}

			const transferResult = await transferFile(file, destPath, preferHardlink);
			result.results.push(transferResult);

			if (transferResult.success) {
				result.successfulFiles++;
				result.totalBytes += transferResult.sizeBytes || 0;

				if (transferResult.mode === 'hardlink') {
					result.hardlinkedCount++;
				} else {
					result.copiedCount++;
				}
			} else {
				result.failedFiles++;
				result.errors.push(`${file}: ${transferResult.error}`);
			}
		}

		result.success = result.failedFiles === 0;
	} catch (error) {
		result.success = false;
		result.errors.push((error as Error).message);
	}

	return result;
}

/**
 * Recursively find files in a directory
 */
async function findFilesRecursive(dir: string, extensions?: string[]): Promise<string[]> {
	const files: string[] = [];

	try {
		const entries = await readdir(dir, { withFileTypes: true });

		for (const entry of entries) {
			const fullPath = join(dir, entry.name);

			if (entry.isDirectory()) {
				// Skip hidden directories and system folders
				if (entry.name.startsWith('.') || entry.name.startsWith('@')) {
					continue;
				}
				const subFiles = await findFilesRecursive(fullPath, extensions);
				files.push(...subFiles);
			} else if (entry.isFile()) {
				// Filter by extension if specified
				if (extensions && extensions.length > 0) {
					const ext = extname(entry.name).toLowerCase();
					if (!extensions.includes(ext)) {
						// Fallback: check magic numbers for extensionless files
						if (ext === '' && (await isVideoFileByMagic(fullPath))) {
							files.push(fullPath);
						}
						continue;
					}
				}
				files.push(fullPath);
			} else if (entry.isSymbolicLink()) {
				// Dirent symlinks are neither files nor directories.
				// Include symlinked files (useful for Altmount/NZBDav Rclone mounts),
				// but avoid recursing through symlinked directories.
				try {
					const targetStats = await stat(fullPath);
					if (!targetStats.isFile()) {
						continue;
					}
				} catch {
					// Broken/unreadable symlink - skip
					continue;
				}
				// The target can be anywhere. A link named movie.mkv that points
				// at the app's database or /etc would otherwise be copied into
				// the library; the guard resolves the link and checks the target.
				if (!(await isDownloadSourceAllowed(fullPath))) {
					logger.warn({ path: fullPath }, 'Skipping symlink that points into a protected path');
					continue;
				}

				// Filter by extension if specified
				if (extensions && extensions.length > 0) {
					const ext = extname(entry.name).toLowerCase();
					if (!extensions.includes(ext)) {
						// Fallback: check magic numbers for extensionless symlinked files
						if (ext === '' && (await isVideoFileByMagic(fullPath))) {
							files.push(fullPath);
						}
						continue;
					}
				}
				files.push(fullPath);
			}
		}
	} catch (error) {
		logger.warn(
			{
				dir,
				error: (error as Error).message
			},
			'Failed to read directory'
		);
	}

	return files;
}

const FILE_TRANSFER_EXTRA_EXTENSIONS = ['.strm'] as const;

export function isVideoFile(filePath: string): boolean {
	return isBaseVideoFile(filePath, FILE_TRANSFER_EXTRA_EXTENSIONS);
}

/**
 * Video file magic number signatures for fallback detection
 */
interface MagicSignature {
	magic: Buffer;
	offset: number;
	format: string;
	extra?: { magic: Buffer; offset: number };
}

const VIDEO_MAGIC_SIGNATURES: MagicSignature[] = [
	{ magic: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), offset: 0, format: 'mkv/webm' },
	{ magic: Buffer.from('ftyp'), offset: 4, format: 'mp4/mov/m4v' },
	{
		magic: Buffer.from('RIFF'),
		offset: 0,
		format: 'avi',
		extra: { magic: Buffer.from('AVI '), offset: 8 }
	},
	{ magic: Buffer.from('FLV'), offset: 0, format: 'flv' }
];

/**
 * Check if a file is a video by reading its magic bytes.
 * Used as fallback when file has no extension.
 */
export async function isVideoFileByMagic(filePath: string): Promise<boolean> {
	let fd;
	try {
		fd = await open(filePath, 'r');
		const buffer = Buffer.alloc(12);
		await fd.read(buffer, 0, 12, 0);

		for (const sig of VIDEO_MAGIC_SIGNATURES) {
			const slice = buffer.subarray(sig.offset, sig.offset + sig.magic.length);
			if (slice.equals(sig.magic)) {
				// Additional check for formats that need secondary verification (like AVI)
				if (sig.extra) {
					const extraSlice = buffer.subarray(
						sig.extra.offset,
						sig.extra.offset + sig.extra.magic.length
					);
					if (!extraSlice.equals(sig.extra.magic)) continue;
				}
				return true;
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		await fd?.close();
	}
}

/**
 * Find all video files in a directory
 */
export async function findVideoFiles(dir: string): Promise<string[]> {
	return findFilesRecursive(dir, [...VIDEO_EXTENSIONS, '.strm']);
}

/**
 * Returns available disk space in bytes for the filesystem containing `targetPath`.
 * Throws if the path doesn't exist or statfs fails.
 */
export async function getAvailableDiskSpaceBytes(targetPath: string): Promise<number> {
	const fs = await statfs(targetPath);
	return fs.bavail * fs.bsize;
}

/**
 * Checks whether the filesystem containing `targetPath` has at least
 * `minimumFreeSpaceGb` GB of free space. Returns false (not enough space) or
 * true (ok). Never throws - logs a warning and returns true on stat failure so
 * that a transient error doesn't block every import.
 */
export async function hasSufficientDiskSpace(
	targetPath: string,
	minimumFreeSpaceGb: number
): Promise<boolean> {
	if (minimumFreeSpaceGb <= 0) return true;
	try {
		const available = await getAvailableDiskSpaceBytes(targetPath);
		const minimumBytes = minimumFreeSpaceGb * 1024 * 1024 * 1024;
		return available >= minimumBytes;
	} catch (err) {
		logger.warn(
			{ targetPath, error: err instanceof Error ? err.message : String(err) },
			'[FileTransfer] Could not check disk space - allowing import to proceed'
		);
		return true;
	}
}

/** Default file mode applied when neither chmodFile nor preservePermissions is configured. */
const DEFAULT_MEDIA_FILE_MODE = 0o644;

/**
 * Resolves the mode a transferred file must end up with, reading it from the
 * source **before** the transfer runs.
 * Priority: explicit `chmodFile` value > `preservePermissions` (the source's
 * own mode) > default 644.
 *
 * The default matters because of the container's umask: the entrypoint sets
 * a process-wide `umask 077` to keep app-internal secrets private, but that
 * also applies to a freshly copied/moved media file, which would otherwise
 * land `0600` - unreadable by a media server running under a different UID
 * (e.g. Plex). See GitHub issue #617. A hardlinked file shares the source's
 * inode, so transferFileWithMode keeps the download client's mode on it unless
 * no one but the owner can read it (applyHardlinkFileMode).
 *
 * This must run before the transfer: a move deletes the source, and stat-ing
 * a path that no longer exists used to leave the destination at the umask
 * mode with nothing but a warning in the log.
 */
export async function resolvePermissionMode(
	sourcePath: string,
	options: { preservePermissions: boolean; chmodFile: string }
): Promise<number> {
	if (options.chmodFile) {
		const explicit = parseInt(options.chmodFile, 8);
		if (!Number.isNaN(explicit)) return explicit;
		logger.warn(
			{ chmodFile: options.chmodFile },
			'[FileTransfer] Invalid chmodFile setting; using the default media file mode'
		);
		return DEFAULT_MEDIA_FILE_MODE;
	}
	if (!options.preservePermissions) return DEFAULT_MEDIA_FILE_MODE;
	try {
		const sourceStat = await stat(sourcePath);
		return sourceStat.mode & 0o777;
	} catch (err) {
		logger.warn(
			{ sourcePath, error: (err as Error).message },
			'[FileTransfer] Could not read source permissions; using the default media file mode'
		);
		return DEFAULT_MEDIA_FILE_MODE;
	}
}

/**
 * Applies `mode` to a hardlinked import only when the file is unreadable to
 * everyone but its owner (the umask-0600 case of issue #617). Any other mode
 * was set by the download client for the inode both paths share, and is kept.
 * Never throws.
 */
export async function applyHardlinkFileMode(destPath: string, mode: number): Promise<void> {
	let current: number;
	try {
		current = (await stat(destPath)).mode & 0o777;
	} catch (err) {
		logger.warn(
			{ destPath, error: (err as Error).message },
			'[FileTransfer] Could not read hardlinked file permissions'
		);
		return;
	}
	if ((current & 0o044) !== 0) {
		logger.debug(
			{ destPath, mode: current.toString(8) },
			"[FileTransfer] Keeping the download client's permissions on a hardlinked file"
		);
		return;
	}
	await applyFileMode(destPath, mode);
}

/**
 * Applies an already-resolved mode to `destPath` after a transfer.
 * Never throws - logs a warning on failure so a permission error never blocks an import.
 */
export async function applyFileMode(destPath: string, mode: number): Promise<void> {
	try {
		if (((await stat(destPath)).mode & 0o777) === mode) return;
		await chmod(destPath, mode);
	} catch (err) {
		logger.warn(
			{ destPath, mode: mode.toString(8), error: (err as Error).message },
			'[FileTransfer] Failed to apply file permissions'
		);
	}
}

/**
 * Copies or moves sidecar files (subtitles, NFO, artwork, etc.) from `sourceDir`
 * to `destDir`. Only files whose lowercase extension appears in `extensions` are
 * transferred. The source directory is scanned non-recursively. Files that already
 * exist at the destination are skipped with a warning.
 *
 * `doMove` mirrors what happened to the main video file: true = move, false = copy.
 */
const ALWAYS_BLOCKED_EXTS = new Set<string>([
	...(DANGEROUS_EXTENSIONS as readonly string[]),
	...(EXECUTABLE_EXTENSIONS as readonly string[])
]);

export async function copyExtraFiles(
	sourceDir: string,
	destDir: string,
	extensions: string[],
	doMove: boolean,
	permissions?: { preservePermissions: boolean; chmodFile: string }
): Promise<void> {
	if (extensions.length === 0) return;
	const normalizedExts = extensions
		.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
		.filter((e) => !ALWAYS_BLOCKED_EXTS.has(e));
	let entries: string[];
	try {
		entries = await readdir(sourceDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const ext = extname(name).toLowerCase();
		if (!normalizedExts.includes(ext)) continue;
		const src = join(sourceDir, name);
		const dst = join(destDir, name);
		try {
			const srcStat = await stat(src);
			if (!srcStat.isFile()) continue;
			if (await fileExists(dst)) {
				logger.debug({ dst }, '[FileTransfer] Extra file already exists at destination, skipping');
				continue;
			}
			// Resolve the mode while the source still exists: a move below
			// removes it, and a post-move read cannot recover its mode.
			const mode = permissions ? await resolvePermissionMode(src, permissions) : null;
			if (doMove) {
				await moveFile(src, dst);
			} else {
				await copyFileNoChmod(src, dst);
			}
			if (mode !== null) {
				await applyFileMode(dst, mode);
			}
			logger.debug({ src, dst, doMove }, '[FileTransfer] Imported extra file');
		} catch (err) {
			logger.warn(
				{ src, dst, error: (err as Error).message },
				'[FileTransfer] Failed to import extra file'
			);
		}
	}
}

/**
 * Moves `filePath` into a `.trash` folder at the root of the library, preserving
 * the path structure beneath `rootFolderPath` so files from different media never
 * collide. The original file is removed; the DB record is untouched by this call.
 */
export async function moveToRecycleBin(filePath: string, rootFolderPath: string): Promise<void> {
	const normalizedRoot = rootFolderPath.endsWith('/')
		? rootFolderPath.slice(0, -1)
		: rootFolderPath;
	const relativePath = filePath.startsWith(normalizedRoot + '/')
		? filePath.slice(normalizedRoot.length + 1)
		: filePath.replace(/^\/+/, '');
	const trashPath = join(normalizedRoot, RECYCLE_BIN_FOLDER, relativePath);
	const result = await moveFile(filePath, trashPath);
	if (!result.success) {
		throw new Error(`Failed to move file to recycle bin: ${result.error}`);
	}
	await recordRecycled(normalizedRoot, trashPath);
	logger.info({ from: filePath, to: trashPath }, '[FileTransfer] Moved file to recycle bin');
}

/**
 * Delete (or recycle, when enabled) a physical file. Centralizes the
 * recycle-vs-unlink decision so every movie-file delete path honors the
 * global recycleEnabled setting consistently. No-op when the file is missing.
 * Filesystem errors PROPAGATE - callers are expected to catch (each delete
 * path wraps this in its own try/catch and continues with DB cleanup).
 */
export async function deletePhysicalFile(
	filePath: string,
	recycleEnabled: boolean,
	rootFolderPath: string
): Promise<void> {
	if (await fileExists(filePath)) {
		if (recycleEnabled) {
			await moveToRecycleBin(filePath, rootFolderPath);
		} else {
			await unlink(filePath);
		}
	}
}

/**
 * Walks up from `startPath` toward `stopAt`, removing each directory that is
 * empty (no remaining files or subdirectories). Stops before removing `stopAt`
 * itself. Safe to call after a move; silently skips non-empty dirs.
 */
export async function removeEmptyDirectories(startPath: string, stopAt: string): Promise<void> {
	const normalizedStop = stopAt.endsWith('/') ? stopAt : stopAt + '/';
	let current = startPath;

	while (current.startsWith(normalizedStop) && current !== stopAt) {
		let entries: string[];
		try {
			const dirEntries = await readdir(current);
			entries = dirEntries;
		} catch {
			break;
		}

		if (entries.length > 0) break;

		try {
			await rmdir(current);
			logger.debug({ dir: current }, '[FileTransfer] Removed empty directory after move');
		} catch {
			break;
		}

		current = current.substring(0, current.lastIndexOf('/')) || '/';
	}
}

/**
 * Recycle bin bookkeeping and automatic emptying.
 *
 * Replaced files and deleted titles go to `<root>/.trash/<relative path>`
 * when the recycle bin is enabled. Nothing ever emptied it, so every upgrade
 * left its old version on disk for good. A rename keeps a file's mtime, and
 * a recycled folder keeps the times of everything inside it, so neither tells
 * when an item entered the bin; changing them needs file ownership the app
 * often lacks (files belong to the download client). The bin therefore keeps
 * its own ledger, `.trash/.cinephage-recycled.json`: top-level entries
 * (relative to `.trash`) and the time each was recycled.
 *
 * Purging removes ledger entries older than the retention period. Items in
 * the bin that the ledger does not know (recycled before the ledger existed)
 * are adopted with the time of the purge, so they get a full retention period
 * before they go.
 */

import { readFile, readdir, rm, rmdir, writeFile, lstat, rename } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'RecycleBin', logDomain: 'imports' });

/** Hidden folder at the top of a root folder that holds recycled items. */
export const RECYCLE_BIN_FOLDER = '.trash';

/** The ledger file inside the bin. */
export const RECYCLE_LEDGER_FILE = '.cinephage-recycled.json';

type Ledger = Record<string, string>;

/** One write at a time per bin: the ledger is read, changed and rewritten. */
const binLocks = new Map<string, Promise<unknown>>();

function withBinLock<T>(bin: string, work: () => Promise<T>): Promise<T> {
	const previous = binLocks.get(bin) ?? Promise.resolve();
	const next = previous.then(work, work);
	binLocks.set(
		bin,
		next.catch(() => undefined)
	);
	return next;
}

function binOf(rootPath: string): string {
	return join(resolve(rootPath), RECYCLE_BIN_FOLDER);
}

async function readLedger(bin: string): Promise<Ledger> {
	try {
		const parsed = JSON.parse(await readFile(join(bin, RECYCLE_LEDGER_FILE), 'utf8'));
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
		logger.warn(
			{ bin, error: error instanceof Error ? error.message : String(error) },
			'[RecycleBin] Unreadable ledger, starting a new one'
		);
		return {};
	}
}

async function writeLedger(bin: string, ledger: Ledger): Promise<void> {
	const target = join(bin, RECYCLE_LEDGER_FILE);
	const temp = `${target}.tmp`;
	await writeFile(temp, JSON.stringify(ledger, null, '\t'));
	await rename(temp, target);
}

/**
 * Note that `destination` (an absolute path inside `<root>/.trash`) was just
 * recycled. Never throws: a ledger that cannot be written only means the item
 * is adopted later, at the next purge.
 */
export async function recordRecycled(
	rootPath: string,
	destination: string,
	now: Date = new Date()
): Promise<void> {
	const bin = binOf(rootPath);
	const rel = relative(bin, resolve(destination));
	if (!rel || rel.startsWith('..') || rel === RECYCLE_LEDGER_FILE) return;
	try {
		await withBinLock(bin, async () => {
			const ledger = await readLedger(bin);
			ledger[rel] = now.toISOString();
			await writeLedger(bin, ledger);
		});
	} catch (error) {
		logger.warn(
			{ destination, error: error instanceof Error ? error.message : String(error) },
			'[RecycleBin] Could not record a recycled item'
		);
	}
}

/** Every file below `dir` (not following symlinks), relative to `base`. */
async function listFiles(dir: string, base: string): Promise<string[]> {
	const out: string[] = [];
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out;
		throw error;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
		else out.push(relative(base, full));
	}
	return out;
}

/** Whether `path` is `entry` itself or lies inside it (both relative to the bin). */
function isUnder(path: string, entry: string): boolean {
	return path === entry || path.startsWith(entry + sep);
}

/** Remove the empty folders left between `start` and the bin itself. */
async function pruneEmptyParents(start: string, bin: string): Promise<void> {
	let current = start;
	while (current !== bin && current.startsWith(bin + sep)) {
		try {
			await rmdir(current);
		} catch {
			return;
		}
		current = dirname(current);
	}
}

export interface RecycleBinPurgeResult {
	/** Top-level ledger entries deleted. */
	deleted: number;
	/** Bytes those entries held (shared hardlinks are freed only when their last link goes). */
	bytes: number;
	/** Items found in the bin without a ledger entry, now stamped. */
	adopted: number;
}

async function sizeOf(path: string): Promise<number> {
	const stats = await lstat(path);
	if (!stats.isDirectory()) return stats.size;
	let total = 0;
	for (const file of await listFiles(path, path)) {
		try {
			total += (await lstat(join(path, file))).size;
		} catch {
			// Gone meanwhile.
		}
	}
	return total;
}

/**
 * Delete what has been in `<root>/.trash` longer than `retentionDays`.
 * `retentionDays <= 0` keeps everything (only adopts unknown items).
 */
export async function purgeRecycleBin(
	rootPath: string,
	retentionDays: number,
	now: Date = new Date()
): Promise<RecycleBinPurgeResult> {
	const bin = binOf(rootPath);
	const result: RecycleBinPurgeResult = { deleted: 0, bytes: 0, adopted: 0 };

	try {
		if (!(await lstat(bin)).isDirectory()) return result;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
		throw error;
	}

	return withBinLock(bin, async () => {
		const ledger = await readLedger(bin);
		const stamp = now.toISOString();

		// Forget entries whose item is gone (restored or removed by hand).
		for (const entry of Object.keys(ledger)) {
			try {
				await lstat(join(bin, entry));
			} catch {
				delete ledger[entry];
			}
		}

		// Adopt files the ledger does not cover.
		const files = (await listFiles(bin, bin)).filter(
			(file) => file !== RECYCLE_LEDGER_FILE && file !== `${RECYCLE_LEDGER_FILE}.tmp`
		);
		const known = Object.keys(ledger);
		for (const file of files) {
			if (!known.some((entry) => isUnder(file, entry))) {
				ledger[file] = stamp;
				result.adopted++;
			}
		}

		if (retentionDays > 0) {
			const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
			for (const [entry, recycledAt] of Object.entries(ledger)) {
				const at = Date.parse(recycledAt);
				if (!Number.isFinite(at) || at > cutoff) continue;
				const full = join(bin, entry);
				try {
					result.bytes += await sizeOf(full);
					await rm(full, { recursive: true, force: true });
					delete ledger[entry];
					result.deleted++;
					await pruneEmptyParents(dirname(full), bin);
				} catch (error) {
					logger.warn(
						{ path: full, error: error instanceof Error ? error.message : String(error) },
						'[RecycleBin] Could not delete an expired item'
					);
				}
			}
		}

		await writeLedger(bin, ledger);
		return result;
	});
}

/**
 * Database Backup Service
 *
 * Two backup types:
 *   pre-update  - Always-on. Runs before schema migrations so users can roll back.
 *                 Kept in DATA_DIR/backups/pre-update/, last 5 retained.
 *   scheduled   - User-configurable daily backups.
 *                 Kept in DATA_DIR/backups/scheduled/ (or user-defined path).
 *
 * Both use better-sqlite3's sqlite.backup() which performs a hot, consistent
 * backup that includes WAL frames - safe to run while the app is live.
 */

import Database from 'better-sqlite3';
import { chmod, mkdir, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { join, parse, relative, resolve, isAbsolute } from 'node:path';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { resolveAppVersion } from '#lib/server/version.js';

const logger = createChildLogger({ logDomain: 'system' as const });

const DATA_DIR = process.env.DATA_DIR || 'data';
const PRE_UPDATE_DIR = join(DATA_DIR, 'backups', 'pre-update');
const DEFAULT_SCHEDULED_DIR = join(DATA_DIR, 'backups', 'scheduled');
const PRE_UPDATE_KEEP = 5;

const SETTINGS_KEY_ENABLED = 'db_backup.scheduled.enabled';
const SETTINGS_KEY_DIRECTORY = 'db_backup.scheduled.directory';
const SETTINGS_KEY_RETENTION = 'db_backup.scheduled.retention_count';
const DEFAULT_RETENTION = 7;

// Only files this service wrote are ever listed or pruned. A directory can hold
// other databases (cinephage.db itself, manual copies), and rotation must never
// touch them.
const SCHEDULED_BACKUP_PATTERN = /^cinephage-backup-\d{4}-\d{2}-\d{2}-\d{6}\.db$/;
const PRE_UPDATE_BACKUP_PATTERN = /^cinephage-pre-update-[^/\\]+-schema\d+-\d{8}\.db$/;

export class BackupDirectoryError extends Error {}

async function canonical(path: string): Promise<string> {
	const absolute = resolve(path);
	try {
		return await realpath(absolute);
	} catch {
		return absolute;
	}
}

function isSameOrInside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Why a scheduled-backup directory is refused, or null when it is fine.
 * The data directory itself, any folder that contains it and filesystem roots
 * are refused: rotation deletes files there, so a backup folder must be a
 * folder of its own.
 */
export async function backupDirectoryProblem(
	directory: string,
	dataDir: string = DATA_DIR
): Promise<string | null> {
	const dir = await canonical(directory);
	const data = await canonical(dataDir);
	if (dir === parse(dir).root) return 'The backup directory cannot be a filesystem root';
	if (isSameOrInside(data, dir))
		return 'The backup directory cannot be the data directory or a folder that contains it';
	return null;
}

export interface DbBackupFile {
	filename: string;
	path: string;
	sizeBytes: number;
	createdAt: string;
}

export interface DbBackupSettings {
	enabled: boolean;
	directory: string;
	retentionCount: number;
}

// ---------------------------------------------------------------------------
// Settings helpers (use the `settings` key-value table directly)
// ---------------------------------------------------------------------------

async function getSetting(key: string): Promise<string | null> {
	const row = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, key))
		.get();
	return row?.value ?? null;
}

async function setSetting(key: string, value: string): Promise<void> {
	await db
		.insert(settings)
		.values({ key, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
}

// ---------------------------------------------------------------------------
// Directory helpers
// ---------------------------------------------------------------------------

async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
}

async function listBackupFiles(dir: string, pattern: RegExp): Promise<DbBackupFile[]> {
	try {
		const entries = await readdir(dir);
		const dbFiles = entries.filter((f) => pattern.test(f)).sort();
		const files: DbBackupFile[] = [];
		for (const filename of dbFiles) {
			const filePath = join(dir, filename);
			try {
				const s = await stat(filePath);
				files.push({
					filename,
					path: filePath,
					sizeBytes: s.size,
					createdAt: s.birthtime.toISOString()
				});
			} catch {
				// skip unreadable files
			}
		}
		return files;
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------------------
// Collapse WAL into the backup file and remove companion files
// ---------------------------------------------------------------------------

// sqlite.backup() copies the source in WAL mode, so SQLite creates .db-shm
// and .db-wal companions at the destination. Opening the backup and switching
// to DELETE journal mode checkpoints + removes those files, leaving one .db.
async function finalizeBackup(backupPath: string): Promise<void> {
	let finalDb: Database.Database | null = null;
	try {
		finalDb = new Database(backupPath);
		finalDb.pragma('wal_checkpoint(TRUNCATE)');
		finalDb.pragma('journal_mode = DELETE');
	} catch (err) {
		logger.warn({ err, backupPath }, '[DbBackup] Failed to finalize backup (WAL cleanup)');
	} finally {
		finalDb?.close();
	}

	// The backup contains the auth tables. SQLite creates it with the process
	// umask (0644 in practice); tighten it before anyone can read it.
	try {
		await chmod(backupPath, 0o600);
	} catch (err) {
		logger.warn({ err, backupPath }, '[DbBackup] Failed to restrict backup permissions');
	}
}

// ---------------------------------------------------------------------------
// Integrity check on a backup file
// ---------------------------------------------------------------------------

function checkIntegrity(backupPath: string): boolean {
	let testDb: Database.Database | null = null;
	try {
		testDb = new Database(backupPath, { readonly: true });
		const result = testDb.pragma('integrity_check', { simple: true }) as string;
		return result === 'ok';
	} catch (err) {
		logger.warn({ err, backupPath }, '[DbBackup] Integrity check failed');
		return false;
	} finally {
		testDb?.close();
	}
}

// ---------------------------------------------------------------------------
// Rotation: keep the N most recent files; delete the rest
// ---------------------------------------------------------------------------

async function pruneBackups(dir: string, pattern: RegExp, keep: number): Promise<void> {
	const files = await listBackupFiles(dir, pattern);

	// Remove excess .db files (oldest first) along with any companion files
	if (files.length > keep) {
		const toDelete = files.slice(0, files.length - keep);
		for (const f of toDelete) {
			for (const suffix of ['', '-shm', '-wal']) {
				const p = f.path + suffix;
				try {
					await unlink(p);
					if (suffix === '') logger.info({ path: p }, '[DbBackup] Pruned old backup');
				} catch {
					// companion may not exist - that's fine
				}
			}
		}
	}

	// Sweep for orphaned companion files whose .db was already removed
	try {
		const entries = await readdir(dir);
		for (const entry of entries) {
			if (!entry.endsWith('.db-shm') && !entry.endsWith('.db-wal')) continue;
			const base = entry.replace(/-(shm|wal)$/, '');
			if (!pattern.test(base)) continue;
			const dbPath = join(dir, base);
			try {
				await stat(dbPath);
			} catch {
				// .db is gone - remove the orphaned companion
				await unlink(join(dir, entry)).catch(() => {});
			}
		}
	} catch {
		// dir may not exist yet
	}
}

// ---------------------------------------------------------------------------
// Backup filename builders
// ---------------------------------------------------------------------------

function todayStr(): string {
	return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

function buildPreUpdateFilename(schemaVersion: number): string {
	const version = resolveAppVersion();
	const date = todayStr();
	return `cinephage-pre-update-${version}-schema${schemaVersion}-${date}.db`;
}

function buildScheduledFilename(): string {
	const ts = new Date().toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
	return `cinephage-backup-${ts}.db`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class DbBackupService {
	/**
	 * Run a backup before schema migrations.
	 * Called from initializeDatabase() when pending migrations are detected.
	 * Uses the raw sqlite handle (before Drizzle is involved).
	 */
	async runPreUpdateBackup(sqlite: Database.Database, schemaVersion: number): Promise<void> {
		await ensureDir(PRE_UPDATE_DIR);
		const filename = buildPreUpdateFilename(schemaVersion);
		const destPath = join(PRE_UPDATE_DIR, filename);

		logger.info({ destPath }, '[DbBackup] Running pre-update backup...');
		const start = Date.now();

		try {
			await sqlite.backup(destPath);
			await finalizeBackup(destPath);
		} catch (err) {
			logger.error({ err, destPath }, '[DbBackup] Pre-update backup failed');
			return;
		}

		const ok = checkIntegrity(destPath);
		if (!ok) {
			logger.error(
				{ destPath },
				'[DbBackup] Pre-update backup failed integrity check - not pruning old backups'
			);
			return;
		}

		logger.info(
			{ destPath, durationMs: Date.now() - start },
			'[DbBackup] Pre-update backup complete'
		);
		await pruneBackups(PRE_UPDATE_DIR, PRE_UPDATE_BACKUP_PATTERN, PRE_UPDATE_KEEP);
	}

	/**
	 * Run a scheduled backup (called by the DbBackup task).
	 * Uses the Drizzle db instance (which wraps the same sqlite handle).
	 */
	async runScheduledBackup(
		sqlite: Database.Database
	): Promise<{ path: string; sizeBytes: number }> {
		const settings = await this.getSettings();
		const dir = settings.directory || DEFAULT_SCHEDULED_DIR;
		const problem = await backupDirectoryProblem(dir);
		if (problem) throw new BackupDirectoryError(`${problem}: ${dir}`);

		await ensureDir(dir);
		const filename = buildScheduledFilename();
		const destPath = join(dir, filename);

		logger.info({ destPath }, '[DbBackup] Running scheduled backup...');
		const start = Date.now();

		await sqlite.backup(destPath);
		await finalizeBackup(destPath);

		const ok = checkIntegrity(destPath);
		if (!ok) {
			await unlink(destPath).catch(() => {});
			throw new Error(`Scheduled backup failed integrity check: ${destPath}`);
		}

		const s = await stat(destPath);
		logger.info(
			{ destPath, durationMs: Date.now() - start, sizeBytes: s.size },
			'[DbBackup] Scheduled backup complete'
		);

		await pruneBackups(dir, SCHEDULED_BACKUP_PATTERN, settings.retentionCount);
		return { path: destPath, sizeBytes: s.size };
	}

	async getSettings(): Promise<DbBackupSettings> {
		const [enabled, directory, retention] = await Promise.all([
			getSetting(SETTINGS_KEY_ENABLED),
			getSetting(SETTINGS_KEY_DIRECTORY),
			getSetting(SETTINGS_KEY_RETENTION)
		]);
		return {
			enabled: enabled !== 'false',
			directory: directory ?? '',
			retentionCount: retention ? parseInt(retention, 10) : DEFAULT_RETENTION
		};
	}

	async updateSettings(patch: Partial<DbBackupSettings>): Promise<void> {
		// Validate before writing anything, so a refused directory saves nothing.
		let directory: string | undefined;
		if (patch.directory !== undefined) {
			// Normalize: treat the default path the same as blank so DATA_DIR moves don't break backups
			const trimmed = patch.directory.trim();
			directory = trimmed === DEFAULT_SCHEDULED_DIR ? '' : trimmed;
			if (directory) {
				const problem = await backupDirectoryProblem(directory);
				if (problem) throw new BackupDirectoryError(problem);
			}
		}

		if (patch.enabled !== undefined) await setSetting(SETTINGS_KEY_ENABLED, String(patch.enabled));
		if (directory !== undefined) await setSetting(SETTINGS_KEY_DIRECTORY, directory);
		if (patch.retentionCount !== undefined)
			await setSetting(SETTINGS_KEY_RETENTION, String(patch.retentionCount));
	}

	async listScheduledBackups(): Promise<DbBackupFile[]> {
		const cfg = await this.getSettings();
		const dir = cfg.directory || DEFAULT_SCHEDULED_DIR;
		return listBackupFiles(dir, SCHEDULED_BACKUP_PATTERN);
	}

	async listPreUpdateBackups(): Promise<DbBackupFile[]> {
		return listBackupFiles(PRE_UPDATE_DIR, PRE_UPDATE_BACKUP_PATTERN);
	}
}

export const dbBackupService = new DbBackupService();

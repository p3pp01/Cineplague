import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { settingsStore } = vi.hoisted(() => ({ settingsStore: new Map<string, string>() }));

// DATA_DIR is read when the service module loads, which happens below.
const root = mkdtempSync(join(tmpdir(), 'dbbackup-'));
const dataDir = join(root, 'data');
mkdirSync(dataDir, { recursive: true });
process.env.DATA_DIR = dataDir;

vi.mock('#lib/server/db/index.js', () => {
	let pendingKey: string | null = null;
	const select = () => ({
		from: () => ({
			where: (condition: { key: string }) => {
				pendingKey = condition.key;
				return {
					get: () => {
						const key = pendingKey as string;
						return settingsStore.has(key) ? { value: settingsStore.get(key) } : undefined;
					}
				};
			}
		})
	});
	const insert = () => ({
		values: (row: { key: string; value: string }) => ({
			onConflictDoUpdate: () => {
				settingsStore.set(row.key, row.value);
			}
		})
	});
	return { db: { select, insert } };
});

vi.mock('drizzle-orm', async (importOriginal) => ({
	...(await importOriginal<typeof import('drizzle-orm')>()),
	eq: (_column: unknown, key: string) => ({ key })
}));

const { BackupDirectoryError, backupDirectoryProblem, dbBackupService } =
	await import('./DbBackupService.js');

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	settingsStore.clear();
});

describe('backupDirectoryProblem', () => {
	it('refuses the data directory, the folders that contain it and roots', async () => {
		expect(await backupDirectoryProblem(dataDir, dataDir)).not.toBeNull();
		expect(await backupDirectoryProblem(`${dataDir}/`, dataDir)).not.toBeNull();
		expect(await backupDirectoryProblem(root, dataDir)).not.toBeNull();
		expect(await backupDirectoryProblem('/', dataDir)).not.toBeNull();
	});

	it('accepts a folder of its own, inside or outside the data directory', async () => {
		expect(await backupDirectoryProblem(join(dataDir, 'backups', 'x'), dataDir)).toBeNull();
		expect(await backupDirectoryProblem(join(root, 'elsewhere'), dataDir)).toBeNull();
	});
});

describe('DbBackupService', () => {
	it('prunes only its own backups and never other databases in the folder', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'dbbackup-shared-'));
		try {
			const foreign = ['cinephage.db', 'notes.db', 'cinephage.pre-manual-2026-12-18.db'];
			for (const name of foreign) writeFileSync(join(dir, name), 'not a backup');
			writeFileSync(join(dir, 'cinephage-backup-2020-01-01-000000.db'), 'old');
			writeFileSync(join(dir, 'cinephage-backup-2020-01-02-000000.db'), 'old');
			writeFileSync(join(dir, 'notes.db-wal'), 'companion of a foreign file');
			settingsStore.set('db_backup.scheduled.directory', dir);
			settingsStore.set('db_backup.scheduled.retention_count', '1');

			const source = new Database(':memory:');
			source.exec('create table t (x integer); insert into t values (1);');
			const result = await dbBackupService.runScheduledBackup(source);
			source.close();

			const left = readdirSync(dir).sort();
			expect(left).toEqual([...foreign, 'notes.db-wal', result.path.split('/').pop()].sort());
			const listed = await dbBackupService.listScheduledBackups();
			expect(listed.map((f) => f.path)).toEqual([result.path]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses to save the data directory as the backup folder', async () => {
		await expect(
			dbBackupService.updateSettings({ enabled: false, directory: dataDir })
		).rejects.toBeInstanceOf(BackupDirectoryError);
		expect(settingsStore.size).toBe(0);
	});

	it('does not back up into a refused folder saved before the check existed', async () => {
		writeFileSync(join(dataDir, 'cinephage.db'), 'live database');
		settingsStore.set('db_backup.scheduled.directory', dataDir);
		settingsStore.set('db_backup.scheduled.retention_count', '1');

		const source = new Database(':memory:');
		await expect(dbBackupService.runScheduledBackup(source)).rejects.toBeInstanceOf(
			BackupDirectoryError
		);
		source.close();
		expect(readdirSync(dataDir)).toContain('cinephage.db');
	});
});

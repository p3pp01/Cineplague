import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/downloadClients/RootFolderService.js', () => ({
	RootFolderService: class {
		getFolders = async () => [];
	}
}));

const base = mkdtempSync(join(tmpdir(), 'import-symlink-'));
const dataDir = join(base, 'config', 'data');
const downloads = join(base, 'downloads', 'Movie.2020');
const mount = join(base, 'rclone', 'Movie.2020');
mkdirSync(dataDir, { recursive: true });
mkdirSync(downloads, { recursive: true });
mkdirSync(mount, { recursive: true });
writeFileSync(join(dataDir, 'cinephage.db'), 'database');
writeFileSync(join(mount, 'Movie.2020.mkv'), 'video');
symlinkSync(join(dataDir, 'cinephage.db'), join(downloads, 'Movie.2020.sample.mkv'));
symlinkSync(join(mount, 'Movie.2020.mkv'), join(downloads, 'Movie.2020.mkv'));

vi.stubEnv('DATA_DIR', dataDir);
const { findVideoFiles } = await import('./FileTransfer.js');

afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(base, { recursive: true, force: true });
});

describe('findVideoFiles with symlinked files', () => {
	it('keeps links to media and skips links into the data directory', async () => {
		const files = await findVideoFiles(downloads);
		expect(files).toEqual([join(downloads, 'Movie.2020.mkv')]);
	});
});

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { rootFolderPathProblem } from './root-folder-policy.js';

const base = mkdtempSync(join(tmpdir(), 'rootpolicy-'));
const dataDir = join(base, 'config', 'data');
mkdirSync(dataDir, { recursive: true });
mkdirSync(join(base, 'media', 'movies'), { recursive: true });

afterAll(() => {
	rmSync(base, { recursive: true, force: true });
});

describe('rootFolderPathProblem', () => {
	it.each(['/', '/etc', '/usr/share', '/proc', '/root/media', '/app', '/app/build', '/config'])(
		'refuses %s',
		async (path) => {
			expect(await rootFolderPathProblem(path, dataDir)).not.toBeNull();
		}
	);

	it('refuses the data directory, what is inside it and what contains it', async () => {
		expect(await rootFolderPathProblem(dataDir, dataDir)).toMatch(/data directory/);
		expect(await rootFolderPathProblem(join(dataDir, 'media'), dataDir)).toMatch(/data directory/);
		expect(await rootFolderPathProblem(join(base, 'config'), dataDir)).toMatch(/data directory/);
		expect(await rootFolderPathProblem(base, dataDir)).toMatch(/data directory/);
	});

	it.each(['/data/media/movies', '/mnt/pool/series', '/srv/media', '/home/user/Videos', '/tmp/x'])(
		'accepts the media mount %s',
		async (path) => {
			expect(await rootFolderPathProblem(path, dataDir)).toBeNull();
		}
	);

	it('accepts a real folder next to the data directory', async () => {
		expect(await rootFolderPathProblem(join(base, 'media', 'movies'), dataDir)).toBeNull();
	});
});

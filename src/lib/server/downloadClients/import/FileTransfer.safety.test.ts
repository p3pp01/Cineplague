/**
 * A transfer must never leave the library worse off than before it started:
 * an existing destination is replaced only by a complete file, a failed write
 * leaves no truncated file behind, and a destination that already is the
 * source is never deleted (by the transfer itself or by the "delete source
 * after" step of a move).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	chmod,
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile
} from 'fs/promises';
import { lstatSync } from 'node:fs';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const failWrites = vi.hoisted(() => ({ enabled: false }));
const crossDevice = vi.hoisted(() => ({ enabled: false }));

// With crossDevice on, a rename between directories fails like one across
// filesystems; a rename within a directory still works.
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	const path = await import('node:path');
	return {
		...actual,
		rename: async (from: string, to: string) => {
			if (crossDevice.enabled && path.dirname(from) !== path.dirname(to)) {
				throw Object.assign(new Error('EXDEV: cross-device link not permitted'), {
					code: 'EXDEV'
				});
			}
			return actual.rename(from, to);
		}
	};
});

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return {
		...actual,
		createWriteStream: ((path: string, options?: unknown) => {
			if (!failWrites.enabled) return actual.createWriteStream(path, options as never);
			// Write the first chunk for real, then fail like a full disk.
			const real = actual.createWriteStream(path);
			let wrote = false;
			return new Writable({
				write(chunk, _encoding, callback) {
					if (wrote) {
						callback(
							Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
						);
						return;
					}
					wrote = true;
					real.write(chunk.subarray(0, Math.max(1, chunk.length >> 1)), callback);
				},
				final(callback) {
					real.end(callback);
				},
				destroy(error, callback) {
					real.end(() => callback(error));
				}
			});
		}) as typeof actual.createWriteStream
	};
});

const {
	transferFile,
	transferFileWithMode,
	moveFile,
	createSymlinkImport,
	ImportMode,
	partialPathFor
} = await import('./FileTransfer');

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('FileTransfer safety', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-transfer-safety-'));
		failWrites.enabled = false;
		crossDevice.enabled = false;
	});

	afterEach(async () => {
		failWrites.enabled = false;
		crossDevice.enabled = false;
		await rm(dir, { recursive: true, force: true });
	});

	async function partials(): Promise<string[]> {
		const found: string[] = [];
		const walk = async (d: string) => {
			for (const entry of await readdir(d, { withFileTypes: true })) {
				if (entry.isDirectory()) await walk(join(d, entry.name));
				else if (entry.name.includes('.cinephage-partial')) found.push(entry.name);
			}
		};
		await walk(dir);
		return found;
	}

	describe('an existing destination survives a failed transfer', () => {
		it.skipIf(isRoot)('when the source cannot be read', async () => {
			const source = join(dir, 'download', 'movie.mkv');
			const dest = join(dir, 'library', 'movie.mkv');
			await mkdir(join(dir, 'library'), { recursive: true });
			await mkdir(join(dir, 'download'), { recursive: true });
			await writeFile(dest, 'old library copy');
			await writeFile(source, 'new release');
			await chmod(source, 0o000);

			const result = await transferFile(source, dest, false);

			expect(result.success).toBe(false);
			expect(await readFile(dest, 'utf8')).toBe('old library copy');
			expect(await partials()).toEqual([]);
		});

		it('when the disk fills up halfway through the copy', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, Buffer.alloc(256 * 1024, 1));
			await writeFile(dest, 'old library copy');
			failWrites.enabled = true;

			const result = await transferFile(source, dest, false);

			expect(result.success).toBe(false);
			expect(result.error).toMatch(/ENOSPC/);
			expect(await readFile(dest, 'utf8')).toBe('old library copy');
			expect(await partials()).toEqual([]);
		});

		it('and no truncated file is left when there was no destination yet', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, Buffer.alloc(256 * 1024, 1));
			failWrites.enabled = true;

			const result = await transferFile(source, dest, false);

			expect(result.success).toBe(false);
			await expect(stat(dest)).rejects.toThrow();
			expect(await partials()).toEqual([]);
		});

		it('when a cross-device move fails to copy', async () => {
			const source = join(dir, 'download', 'movie.mkv');
			const dest = join(dir, 'library', 'movie.mkv');
			await mkdir(join(dir, 'download'), { recursive: true });
			await mkdir(join(dir, 'library'), { recursive: true });
			await writeFile(source, Buffer.alloc(256 * 1024, 1));
			await writeFile(dest, 'old library copy');
			crossDevice.enabled = true;
			failWrites.enabled = true;

			const result = await moveFile(source, dest);

			expect(result.success).toBe(false);
			expect((await stat(source)).size).toBe(256 * 1024);
			expect(await readFile(dest, 'utf8')).toBe('old library copy');
			expect(await partials()).toEqual([]);
		});
	});

	describe('a cross-device move', () => {
		it('copies beside the destination, swaps it in and removes the source', async () => {
			const source = join(dir, 'download', 'movie.mkv');
			const dest = join(dir, 'library', 'movie.mkv');
			await mkdir(join(dir, 'download'), { recursive: true });
			await mkdir(join(dir, 'library'), { recursive: true });
			await writeFile(source, 'new release');
			await writeFile(dest, 'old library copy');
			crossDevice.enabled = true;

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);
			expect(await readFile(dest, 'utf8')).toBe('new release');
			await expect(stat(source)).rejects.toThrow();
			expect(await partials()).toEqual([]);
		});
	});

	describe('replacing an existing destination', () => {
		it('swaps in the complete new copy and leaves no partial file', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'new release');
			await writeFile(dest, 'old library copy');

			const result = await transferFile(source, dest, false);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('copy');
			expect(await readFile(dest, 'utf8')).toBe('new release');
			expect(await partials()).toEqual([]);
		});

		it('swaps in a hardlink over an existing file', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'new release');
			await writeFile(dest, 'old library copy');

			const result = await transferFile(source, dest, true);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('hardlink');
			expect((await stat(dest)).ino).toBe((await stat(source)).ino);
			expect(await partials()).toEqual([]);
		});

		it('replaces a symlink pointing at the source with a real file', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'new release');
			await symlink(source, dest);

			const result = await transferFile(source, dest, false);

			expect(result.success).toBe(true);
			expect(lstatSync(dest).isSymbolicLink()).toBe(false);
			expect(await readFile(source, 'utf8')).toBe('new release');
			expect(await readFile(dest, 'utf8')).toBe('new release');
		});

		it('replaces an existing file with a symlink import', async () => {
			const source = join(dir, 'movie.new.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'new release');
			await writeFile(dest, 'old library copy');

			const result = await createSymlinkImport(source, dest);

			expect(result.success).toBe(true);
			expect(lstatSync(dest).isSymbolicLink()).toBe(true);
			expect(await readFile(dest, 'utf8')).toBe('new release');
			expect(await partials()).toEqual([]);
		});
	});

	describe('a destination that already is the source', () => {
		it('is left alone by transferFile on the same path', async () => {
			const file = join(dir, 'movie.mkv');
			await writeFile(file, 'only copy');

			const result = await transferFile(file, file, true);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('skip-duplicate');
			expect(await readFile(file, 'utf8')).toBe('only copy');
		});

		it('is not deleted by the delete-source-after step of an auto move', async () => {
			const file = join(dir, 'movie.mkv');
			await writeFile(file, 'only copy');

			const result = await transferFileWithMode(file, file, {
				importMode: ImportMode.Auto,
				canMoveFiles: true
			});

			expect(result.success).toBe(true);
			expect(result.mode).toBe('skip-duplicate');
			expect(await readFile(file, 'utf8')).toBe('only copy');
		});

		it('keeps an existing hardlink of the source', async () => {
			const source = join(dir, 'download.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'shared bytes');
			await link(source, dest);

			const result = await transferFileWithMode(source, dest, {
				importMode: ImportMode.Auto,
				canMoveFiles: true
			});

			expect(result.success).toBe(true);
			expect(await readFile(dest, 'utf8')).toBe('shared bytes');
			expect(await readFile(source, 'utf8')).toBe('shared bytes');
		});

		it('is not deleted by moveFile onto another name of the same file', async () => {
			// Stands in for a case-only rename on a case-insensitive filesystem,
			// where both names are one directory entry.
			const source = join(dir, 'Movie.mkv');
			const dest = join(dir, 'movie.mkv');
			await writeFile(source, 'only copy');
			await link(source, dest);

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);
			expect(await readFile(dest, 'utf8')).toBe('only copy');
		});

		it('is refused by a symlink import instead of linking the file to itself', async () => {
			const file = join(dir, 'movie.mkv');
			await writeFile(file, 'only copy');

			const result = await createSymlinkImport(file, file);

			expect(result.success).toBe(false);
			expect(lstatSync(file).isSymbolicLink()).toBe(false);
			expect(await readFile(file, 'utf8')).toBe('only copy');
		});
	});

	describe('a long destination name', () => {
		const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
		// 251 bytes: a valid name whose temporary ".<name>.<id>.cinephage-partial"
		// sibling used to exceed 255 bytes and fail with ENAMETOOLONG.
		const longName = `${'Anche il consiglio studentesco cade in fallo’ '.repeat(5)}`.slice(0, 200);
		const fileName = () => {
			let name = longName;
			while (bytes(name + '.mkv') < 251) name += 'x';
			return name + '.mkv';
		};

		it('keeps the partial name within the filesystem limit', () => {
			const partial = partialPathFor(join(dir, fileName()));
			const name = partial.slice(dir.length + 1);

			expect(bytes(name)).toBeLessThanOrEqual(255);
			expect(name.startsWith('.')).toBe(true);
			expect(name.endsWith('.cinephage-partial')).toBe(true);
		});

		it('leaves a short partial name readable', () => {
			const partial = partialPathFor(join(dir, 'movie.mkv'));

			expect(partial).toMatch(/\/\.movie\.mkv\.[0-9a-f]{8}\.cinephage-partial$/);
		});

		it.each([
			['hardlinks', true],
			['copies', false]
		])('%s onto a destination near the limit', async (_label, preferHardlink) => {
			const source = join(dir, 'source.mkv');
			const dest = join(dir, fileName());
			await writeFile(source, 'new release');

			const result = await transferFile(source, dest, preferHardlink);

			expect(result.success).toBe(true);
			expect(await readFile(dest, 'utf8')).toBe('new release');
			expect(await partials()).toEqual([]);
		});
	});
});

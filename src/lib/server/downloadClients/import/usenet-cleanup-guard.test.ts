import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkUsenetSourceDeletable, type UsenetCleanupScope } from './usenet-cleanup-guard.js';

describe('checkUsenetSourceDeletable', () => {
	let base: string;
	let downloads: string;
	let library: string;
	let scope: UsenetCleanupScope;

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), 'usenet-guard-'));
		downloads = join(base, 'data', 'usenet', 'complete');
		library = join(base, 'data', 'media', 'tv');
		await mkdir(join(downloads, 'tv', 'Show.S01E01'), { recursive: true });
		await mkdir(join(library, 'Show'), { recursive: true });
		scope = {
			clientRoots: [downloads],
			sharedRoots: [downloads, join(downloads, 'tv')],
			libraryRoots: [library],
			isAllowed: async () => true
		};
	});

	afterEach(async () => {
		await rm(base, { recursive: true, force: true });
	});

	it("allows one download's own folder inside the client's folder", async () => {
		const result = await checkUsenetSourceDeletable(join(downloads, 'tv', 'Show.S01E01'), scope);
		expect(result.refusal).toBeNull();
		expect(result.realPath).toBe(join(downloads, 'tv', 'Show.S01E01'));
	});

	it('refuses a category folder shared by many downloads', async () => {
		const result = await checkUsenetSourceDeletable(join(downloads, 'tv'), scope);
		expect(result.refusal).toMatch(/shared/);
	});

	it("refuses a library folder reported as the download's path", async () => {
		const result = await checkUsenetSourceDeletable(join(library, 'Show'), scope);
		expect(result.refusal).toMatch(/outside the download client/);
	});

	it('refuses a library folder even when no client folder is configured', async () => {
		const result = await checkUsenetSourceDeletable(join(library, 'Show'), {
			...scope,
			clientRoots: [],
			sharedRoots: []
		});
		expect(result.refusal).toMatch(/library root/);
	});

	it('refuses a folder that contains a library root', async () => {
		const result = await checkUsenetSourceDeletable(join(base, 'data', 'media'), {
			...scope,
			clientRoots: []
		});
		expect(result.refusal).toMatch(/library root/);
	});

	it('refuses a symbolic link, whatever it points to', async () => {
		const link = join(downloads, 'tv', 'link');
		await symlink(join(library, 'Show'), link);
		const result = await checkUsenetSourceDeletable(link, scope);
		expect(result.refusal).toMatch(/symbolic link/);
	});

	it('refuses a protected folder', async () => {
		const result = await checkUsenetSourceDeletable(join(downloads, 'tv', 'Show.S01E01'), {
			...scope,
			isAllowed: async () => false
		});
		expect(result.refusal).toMatch(/protected/);
	});

	it('refuses shallow paths', async () => {
		const result = await checkUsenetSourceDeletable('/data/usenet', { ...scope, clientRoots: [] });
		expect(result.refusal).toMatch(/base directory/);
	});
});

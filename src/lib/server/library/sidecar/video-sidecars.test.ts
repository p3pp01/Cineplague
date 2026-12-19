import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyVideoSidecar, listVideoSidecars, videoStem } from './video-sidecars';

describe('classifyVideoSidecar', () => {
	const stem = 'Show - S01E01 - Pilot';

	it.each([
		['.it.srt', 'subtitle'],
		['.en.ass', 'subtitle'],
		['.en.hi.srt', 'subtitle'],
		['.it.forced.srt', 'subtitle'],
		['.pt-BR.srt', 'subtitle'],
		['.srt', 'subtitle'],
		['.en.sdh.vtt', 'subtitle'],
		['.idx', 'subtitle'],
		['.en.sup', 'subtitle'],
		['-thumb.jpg', 'thumb'],
		['-thumb.png', 'thumb']
	])('recognizes "%s" as a %s sidecar', (suffix, kind) => {
		expect(classifyVideoSidecar(`${stem}${suffix}`, stem)).toEqual({ suffix, kind });
	});

	it.each([
		`${stem}.mkv`,
		`${stem}.nfo`,
		`${stem}-poster.jpg`,
		`${stem} 2.en.srt`,
		`${stem}.Repack.en.srt`,
		`${stem}E02.it.srt`,
		'Other.it.srt',
		'poster.jpg'
	])('does not claim "%s"', (name) => {
		expect(classifyVideoSidecar(name, stem)).toBeNull();
	});
});

describe('listVideoSidecars', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'video-sidecars-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("lists only the video's own sidecars in its directory", async () => {
		for (const name of [
			'Ep.mkv',
			'Ep.nfo',
			'Ep.it.srt',
			'Ep.en.hi.srt',
			'Ep-thumb.jpg',
			'Ep 2.mkv',
			'Ep 2.it.srt',
			'tvshow.nfo'
		]) {
			await writeFile(join(dir, name), 'x');
		}

		const sidecars = await listVideoSidecars(join(dir, 'Ep.mkv'));

		expect(sidecars.map((s) => s.name).sort()).toEqual([
			'Ep-thumb.jpg',
			'Ep.en.hi.srt',
			'Ep.it.srt'
		]);
		expect(sidecars.find((s) => s.name === 'Ep.en.hi.srt')).toEqual({
			name: 'Ep.en.hi.srt',
			path: join(dir, 'Ep.en.hi.srt'),
			suffix: '.en.hi.srt',
			kind: 'subtitle'
		});
	});

	it('throws when the directory cannot be read', async () => {
		await expect(listVideoSidecars(join(dir, 'missing', 'Ep.mkv'))).rejects.toThrow();
	});

	it('derives the stem from the last extension only', () => {
		expect(videoStem('/a/Show.S01E01.1080p.mkv')).toBe('Show.S01E01.1080p');
	});
});

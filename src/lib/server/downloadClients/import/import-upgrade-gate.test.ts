import { describe, expect, it } from 'vitest';
import { filesNeedingImportDecision } from './import-upgrade-gate.js';

const GRAB = '2026-12-16T03:36:41.018Z';

function file(id: string, dateAdded: string | null, extra: Record<string, unknown> = {}) {
	return { id, relativePath: `Season 01/${id}.mkv`, dateAdded, infoHash: null, ...extra };
}

describe('filesNeedingImportDecision', () => {
	it('judges an enrolled download against every existing file', () => {
		const files = [
			file('old', '2026-01-01T00:00:00.000Z'),
			file('new', '2026-12-20T00:00:00.000Z')
		];
		const judged = filesNeedingImportDecision(
			{
				origin: 'unmatched_enroll',
				addedAt: '2026-12-21T00:00:00.000Z',
				infoHash: 'x',
				protocol: 'torrent'
			},
			files
		);
		expect(judged.map((f) => f.id)).toEqual(['old', 'new']);
	});

	it('judges a grab only against files added after it was grabbed', () => {
		const files = [
			file('old', '2026-01-01T00:00:00.000Z'),
			file('new', '2026-12-20T00:15:36.701Z')
		];
		const judged = filesNeedingImportDecision(
			{ origin: null, addedAt: GRAB, infoHash: 'x', protocol: 'torrent' },
			files
		);
		expect(judged.map((f) => f.id)).toEqual(['new']);
	});

	it('ignores files of the same release and .strm placeholders', () => {
		const files = [
			file('same', '2026-12-20T00:00:00.000Z', { infoHash: 'ABC' }),
			file('strm', '2026-12-20T00:00:00.000Z', { relativePath: 'Season 01/x.strm' }),
			file('other', '2026-12-20T00:00:00.000Z', { infoHash: 'def' })
		];
		const judged = filesNeedingImportDecision(
			{ origin: 'unmatched_enroll', addedAt: null, infoHash: 'abc', protocol: 'torrent' },
			files
		);
		expect(judged.map((f) => f.id)).toEqual(['other']);
	});

	it('trusts a grab with no grab time or files with no date', () => {
		const files = [file('undated', null)];
		expect(
			filesNeedingImportDecision(
				{ origin: null, addedAt: null, infoHash: null, protocol: 'torrent' },
				[file('x', '2026-12-20T00:00:00.000Z')]
			)
		).toEqual([]);
		expect(
			filesNeedingImportDecision(
				{ origin: null, addedAt: GRAB, infoHash: null, protocol: 'torrent' },
				files
			)
		).toEqual([]);
	});
});

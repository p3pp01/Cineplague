/**
 * Anime "Season N - EE" corpus.
 *
 * Corpus: ./fixtures/anime-season-dash-titles.txt - release names, each
 * followed by an `# expect:` line (see the corpus header for the format).
 *
 * Every title is checked twice: through parseRelease, which is how indexer
 * results are read for searches and grabs, and through extractEpisode on the
 * raw name, which is how the AnimeTosho subtitle provider reads file names.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parseRelease } from './ReleaseParser';
import { extractEpisode } from './patterns/episode';
import type { EpisodeInfo } from './types';

const CORPUS = path.join(
	fileURLToPath(new URL('.', import.meta.url)),
	'fixtures',
	'anime-season-dash-titles.txt'
);

type Expectation =
	| { kind: 'episode'; season: number; episode: number }
	| { kind: 'pack'; season: number }
	| { kind: 'pack'; seasons: number[] };

function parseExpectLine(line: string): Expectation {
	let m = line.match(/^episode\s+season=(\d+)\s+ep=(\d+)$/);
	if (m) return { kind: 'episode', season: Number(m[1]), episode: Number(m[2]) };
	m = line.match(/^pack\s+seasons=(\d+)-(\d+)$/);
	if (m) {
		const seasons: number[] = [];
		for (let s = Number(m[1]); s <= Number(m[2]); s++) seasons.push(s);
		return { kind: 'pack', seasons };
	}
	m = line.match(/^pack\s+season=(\d+)$/);
	if (m) return { kind: 'pack', season: Number(m[1]) };
	throw new Error(`unreadable expect line: "${line}"`);
}

function readCorpus(file: string): { title: string; expect: Expectation }[] {
	const out: { title: string; expect?: Expectation }[] = [];
	for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith('#')) {
			const em = line.match(/^#\s*expect:\s*(.+)$/);
			// an "# expect:" line belongs to the title directly ABOVE it
			if (em && out.length) out[out.length - 1].expect = parseExpectLine(em[1].trim());
			continue;
		}
		out.push({ title: line });
	}
	const missing = out.filter((i) => !i.expect);
	if (missing.length > 0) {
		throw new Error(`corpus titles without an expect line: ${missing.map((i) => i.title)}`);
	}
	return out as { title: string; expect: Expectation }[];
}

function expectInfo(info: EpisodeInfo | undefined, exp: Expectation): void {
	expect(info).toBeDefined();
	if (exp.kind === 'episode') {
		expect(info).toMatchObject({
			season: exp.season,
			episodes: [exp.episode],
			isSeasonPack: false,
			isCompleteSeries: false
		});
		expect(info!.seasons).toBeUndefined();
		return;
	}
	expect(info!.isSeasonPack).toBe(true);
	if ('seasons' in exp) {
		expect(info!.seasons).toEqual(exp.seasons);
	} else {
		expect(info!.season).toBe(exp.season);
		expect(info!.seasons).toBeUndefined();
	}
}

const items = readCorpus(CORPUS);
if (items.length === 0) throw new Error(`corpus at ${CORPUS} yielded no titles`);

describe('anime "Season N - EE" corpus', () => {
	for (const { title, expect: exp } of items) {
		it(`parseRelease: ${title}`, () => {
			expectInfo(parseRelease(title).episode, exp);
		});
		it(`extractEpisode (raw name): ${title}`, () => {
			expectInfo(extractEpisode(title)?.info, exp);
		});
	}
});

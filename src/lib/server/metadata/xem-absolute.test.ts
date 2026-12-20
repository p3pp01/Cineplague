import { describe, expect, it } from 'vitest';
import {
	buildTvdbToSceneAbsolute,
	parseXemMap,
	planXemAbsoluteNumbers,
	seasonSizesMatchTvdb,
	type LibraryEpisodeNumbering,
	type XemMapEntry
} from './xem-absolute.js';

/** XEM entry whose scene numbering is TVDB's own absolute order (Detective Conan's case). */
function entry(season: number, episode: number, absolute: number, sceneAbsolute = absolute) {
	return {
		tvdb: { season, episode, absolute },
		scene: { season: 1, episode: sceneAbsolute, absolute: sceneAbsolute }
	} satisfies XemMapEntry;
}

/** Entries for consecutive seasons of the given sizes, numbered 1..N across them. */
function xemSeasons(sizes: number[]): XemMapEntry[] {
	const entries: XemMapEntry[] = [];
	let absolute = 0;
	sizes.forEach((size, index) => {
		for (let episode = 1; episode <= size; episode++) {
			entries.push(entry(index + 1, episode, ++absolute));
		}
	});
	return entries;
}

/** Library rows for consecutive seasons of the given sizes, no stored numbers. */
function librarySeasons(sizes: number[]): LibraryEpisodeNumbering[] {
	const rows: LibraryEpisodeNumbering[] = [];
	sizes.forEach((size, index) => {
		for (let episode = 1; episode <= size; episode++) {
			rows.push({
				id: `s${index + 1}e${episode}`,
				seasonNumber: index + 1,
				episodeNumber: episode,
				absoluteEpisodeNumber: null
			});
		}
	});
	return rows;
}

function sizes(record: Record<number, number>): Map<number, number> {
	return new Map(Object.entries(record).map(([season, size]) => [Number(season), size]));
}

describe('parseXemMap', () => {
	it('reads the tvdb and scene numbering of each entry', () => {
		expect(
			parseXemMap({
				result: 'success',
				data: [
					{
						scene: { season: 1, episode: 1225, absolute: 1225 },
						anidb: { season: 1, episode: 1225, absolute: 1225 },
						tvdb: { season: 34, episode: 39, absolute: 1225 }
					}
				],
				message: 'full mapping for 72454 on tvdb. this was a cached version'
			})
		).toEqual([
			{
				tvdb: { season: 34, episode: 39, absolute: 1225 },
				scene: { season: 1, episode: 1225, absolute: 1225 }
			}
		]);
	});

	it('returns null when XEM does not know the show', () => {
		expect(
			parseXemMap({
				result: 'failure',
				data: [],
				message: 'no show with the tvdb_id 999999999 found'
			})
		).toBeNull();
		expect(parseXemMap('nope')).toBeNull();
	});

	it('drops entries without a complete tvdb and scene numbering', () => {
		expect(
			parseXemMap({
				result: 'success',
				data: [
					{ tvdb: { season: 1, episode: 1, absolute: 1 } },
					{ tvdb: { season: 1, episode: 2 }, scene: { season: 1, episode: 2, absolute: 2 } },
					entry(1, 3, 3)
				]
			})
		).toEqual([entry(1, 3, 3)]);
	});
});

describe('buildTvdbToSceneAbsolute', () => {
	it('maps TVDB season/episode to the scene absolute number', () => {
		const map = buildTvdbToSceneAbsolute([entry(2, 1, 40, 41)]);
		expect(map.get('2x1')).toBe(41);
	});

	it('leaves out specials and numbers given to more than one TVDB episode', () => {
		const map = buildTvdbToSceneAbsolute([
			entry(0, 1, 0, 5),
			entry(1, 1, 1),
			entry(1, 2, 2, 2),
			entry(1, 3, 3, 2)
		]);
		expect([...map.entries()]).toEqual([['1x1', 1]]);
	});

	it('leaves out a TVDB episode listed twice with different numbers', () => {
		const map = buildTvdbToSceneAbsolute([entry(1, 1, 1), entry(1, 1, 1, 7), entry(1, 2, 2)]);
		expect([...map.entries()]).toEqual([['1x2', 2]]);
	});
});

describe('seasonSizesMatchTvdb', () => {
	it('matches identical seasons', () => {
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 24 }), sizes({ 1: 26, 2: 24 }))).toBe(true);
	});

	it('tolerates a shared latest season that one side lists further', () => {
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 3 }), sizes({ 1: 26, 2: 2 }))).toBe(true);
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 2 }), sizes({ 1: 26, 2: 3 }))).toBe(true);
	});

	it('tolerates a new season only one side lists yet', () => {
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 24, 3: 1 }), sizes({ 1: 26, 2: 24 }))).toBe(true);
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 24 }), sizes({ 1: 26, 2: 24, 3: 1 }))).toBe(true);
	});

	it('rejects a season of a different size before the latest one', () => {
		expect(seasonSizesMatchTvdb(sizes({ 1: 25, 2: 24 }), sizes({ 1: 26, 2: 24 }))).toBe(false);
		// The library's last season is complete on TVDB's side, so it must match.
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 2: 20 }), sizes({ 1: 26, 2: 24, 3: 5 }))).toBe(
			false
		);
	});

	it('rejects a season one side lacks', () => {
		expect(seasonSizesMatchTvdb(sizes({ 1: 50 }), sizes({ 1: 26, 2: 24 }))).toBe(false);
		expect(seasonSizesMatchTvdb(sizes({ 1: 26, 3: 24 }), sizes({ 1: 26, 2: 24, 3: 24 }))).toBe(
			false
		);
	});

	it('rejects an empty side', () => {
		expect(seasonSizesMatchTvdb(new Map(), sizes({ 1: 26 }))).toBe(false);
		expect(seasonSizesMatchTvdb(sizes({ 1: 26 }), new Map())).toBe(false);
	});
});

describe('planXemAbsoluteNumbers', () => {
	it('gives nothing to TVmaze and IMDb numbering', () => {
		for (const ordering of ['tvmaze', 'imdb'] as const) {
			expect(planXemAbsoluteNumbers(ordering, librarySeasons([2]), xemSeasons([2]))).toEqual({
				eligible: false,
				reason: 'ordering'
			});
		}
	});

	it('gives nothing when XEM lists no regular episode', () => {
		expect(planXemAbsoluteNumbers('tvdb', librarySeasons([2]), [entry(0, 1, 0)])).toEqual({
			eligible: false,
			reason: 'empty-map'
		});
	});

	it('gives nothing to a TMDB group whose seasons are not TVDB’s', () => {
		// Italy split some long episodes in two: 27 episodes where TVDB has 26.
		expect(
			planXemAbsoluteNumbers('tmdb_group', librarySeasons([27, 24]), xemSeasons([26, 24]))
		).toEqual({ eligible: false, reason: 'season-sizes' });
	});

	it('numbers TMDB seasons that equal TVDB’s, and only those', () => {
		const plan = planXemAbsoluteNumbers('tmdb', librarySeasons([12, 12]), [
			...xemSeasons([12]),
			entry(2, 1, 13, 13)
		]);
		expect(plan).toMatchObject({ eligible: true, mapped: 13, unmapped: 11 });
		// TMDB cut the run into one long season where TVDB has two.
		expect(planXemAbsoluteNumbers('tmdb', librarySeasons([24]), xemSeasons([12, 12]))).toEqual({
			eligible: false,
			reason: 'season-sizes'
		});
	});

	it('skips scene numbers that restart with a sequel season (Call of the Night)', () => {
		// XEM: S01E01-13 are scene 1-13, S02E01-12 are scene 1-12 again.
		const xem = [
			...xemSeasons([13]),
			...Array.from({ length: 12 }, (_, i) => entry(2, i + 1, 14 + i, i + 1))
		];
		expect(planXemAbsoluteNumbers('tmdb', librarySeasons([13, 12]), xem)).toEqual({
			eligible: true,
			updates: [{ id: 's1e13', absoluteEpisodeNumber: 13 }],
			mapped: 1,
			unmapped: 24
		});
	});

	it('numbers a new episode of the next season (Detective Conan S35E01 = 1226)', () => {
		// TVDB season sizes of Detective Conan (tvdb 72454) on XEM, 1225 episodes.
		const conanSeasons = [
			28, 26, 28, 24, 28, 28, 31, 26, 35, 31, 30, 38, 36, 37, 39, 25, 33, 42, 40, 40, 35, 43, 39,
			41, 83, 40, 38, 28, 40, 35, 41, 39, 39, 39
		];
		const library = librarySeasons([...conanSeasons, 1]);
		// Earlier refreshes stored 1..1225; the group and XEM now both list S35E01.
		library.forEach((row, index) => {
			if (row.seasonNumber <= conanSeasons.length) row.absoluteEpisodeNumber = index + 1;
		});
		const xem = [...xemSeasons(conanSeasons), entry(35, 1, 1226)];
		const plan = planXemAbsoluteNumbers('tmdb_group', library, xem);
		expect(plan).toEqual({
			eligible: true,
			updates: [{ id: 's35e1', absoluteEpisodeNumber: 1226 }],
			mapped: 1226,
			unmapped: 0
		});
	});

	it('leaves a new episode XEM does not list yet without a number', () => {
		const plan = planXemAbsoluteNumbers('tmdb_group', librarySeasons([3, 1]), xemSeasons([3]));
		expect(plan).toEqual({
			eligible: true,
			updates: [
				{ id: 's1e1', absoluteEpisodeNumber: 1 },
				{ id: 's1e2', absoluteEpisodeNumber: 2 },
				{ id: 's1e3', absoluteEpisodeNumber: 3 }
			],
			mapped: 3,
			unmapped: 1
		});
	});

	it('writes the scene absolute number, not TVDB’s', () => {
		const plan = planXemAbsoluteNumbers('tvdb', librarySeasons([1, 1]), [
			entry(1, 1, 1, 1),
			entry(2, 1, 2, 3)
		]);
		expect(plan.eligible && plan.updates).toEqual([
			{ id: 's1e1', absoluteEpisodeNumber: 1 },
			{ id: 's2e1', absoluteEpisodeNumber: 3 }
		]);
	});

	it('numbers a TVDB-ordered series even when XEM lags a whole season behind', () => {
		const plan = planXemAbsoluteNumbers('tvdb', librarySeasons([2, 2, 2]), xemSeasons([2, 2]));
		expect(plan.eligible && plan.mapped).toBe(4);
	});

	it('overwrites stored numbers XEM disagrees with, and clears a number now given elsewhere', () => {
		const library = librarySeasons([2, 1]);
		library[0].absoluteEpisodeNumber = 1;
		library[1].absoluteEpisodeNumber = 5;
		// A stale number on an episode XEM does not map collides with S02E01's.
		library.push({ id: 'old', seasonNumber: 0, episodeNumber: 1, absoluteEpisodeNumber: 3 });
		const plan = planXemAbsoluteNumbers('tvdb', library, xemSeasons([2, 1]));
		expect(plan).toEqual({
			eligible: true,
			updates: [
				{ id: 's1e2', absoluteEpisodeNumber: 2 },
				{ id: 's2e1', absoluteEpisodeNumber: 3 },
				{ id: 'old', absoluteEpisodeNumber: null }
			],
			mapped: 3,
			unmapped: 0
		});
	});

	it('changes nothing when every number is already stored', () => {
		const library = librarySeasons([2, 2]).map((row, index) => ({
			...row,
			absoluteEpisodeNumber: index + 1
		}));
		expect(planXemAbsoluteNumbers('tmdb_group', library, xemSeasons([2, 2]))).toEqual({
			eligible: true,
			updates: [],
			mapped: 4,
			unmapped: 0
		});
	});
});

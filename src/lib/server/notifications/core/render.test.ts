import { describe, expect, it } from 'vitest';
import { renderNotification, renderTestNotification, eventLabel, eventColor } from './render.js';

describe('renderNotification', () => {
	it('titles an import with the media title and year', () => {
		const message = renderNotification({
			event: 'import',
			media: { type: 'movie', title: 'Dune: Part Two', year: 2024 },
			quality: '2160p WEB-DL',
			releaseName: 'Dune.Part.Two.2024.2160p.WEB-DL',
			summary: 'Movie imported into the library'
		});

		expect(message.title).toBe('Imported: Dune: Part Two (2024)');
		expect(message.body).toBe('Movie imported into the library');
		expect(message.fields).toEqual(
			expect.arrayContaining([
				{ name: 'Media', value: 'Dune: Part Two (2024)' },
				{ name: 'Quality', value: '2160p WEB-DL' },
				{ name: 'Release', value: 'Dune.Part.Two.2024.2160p.WEB-DL' }
			])
		);
	});

	it('compresses a long episode list instead of listing every episode', () => {
		const episodes = Array.from({ length: 8 }, (_, index) => ({
			seasonNumber: 2,
			episodeNumber: index + 1,
			title: `Episode ${index + 1}`
		}));
		const message = renderNotification({
			event: 'import',
			media: { type: 'series', title: 'Severance' },
			episodes
		});

		expect(message.fields).toEqual(
			expect.arrayContaining([{ name: 'Episodes', value: 'S02E01 – S02E08 (8 episodes)' }])
		);
	});

	it('lists a short episode set individually', () => {
		const message = renderNotification({
			event: 'grab',
			media: { type: 'series', title: 'Severance' },
			episodes: [
				{ seasonNumber: 1, episodeNumber: 2, title: 'Half Loop' },
				{ seasonNumber: 1, episodeNumber: 3 }
			]
		});

		expect(message.fields).toEqual(
			expect.arrayContaining([{ name: 'Episodes', value: 'S01E02 Half Loop, S01E03' }])
		);
	});

	it('falls back to an event label when no subject is known', () => {
		const message = renderNotification({ event: 'request_pending' });
		expect(message.title).toBe('New request');
		expect(message.body.length).toBeGreaterThan(0);
	});

	it('gives declining and failing events the error colour', () => {
		expect(eventColor('request_declined')).toBe(eventColor('request_failed'));
		expect(eventColor('import')).not.toBe(eventColor('request_failed'));
		expect(eventLabel('request_available')).toBe('Request available');
	});

	it('builds a canned test message', () => {
		const message = renderTestNotification();
		expect(message.event).toBe('test');
		expect(message.title).toBe('Cineplague test notification');
		expect(message.body).toContain('test notification');
	});
});

describe('search attention rendering', () => {
	it('titles an indexer outage with its task and carries the error', () => {
		const rendered = renderNotification({
			event: 'search_attention',
			attention: {
				reason: 'indexer_outage',
				task: 'Missing Content Search',
				count: 12,
				error: 'All 2 indexers failed: A: HTTP 503; B: HTTP 503'
			},
			summary: '12 searches in Missing Content Search could not reach any indexer'
		});

		expect(rendered.title).toBe('Search needs attention: Missing Content Search');
		expect(rendered.body).toContain('could not reach any indexer');
		expect(rendered.body).toContain('All 2 indexers failed');
		expect(rendered.fields).toContainEqual({
			name: 'Error',
			value: 'All 2 indexers failed: A: HTTP 503; B: HTTP 503'
		});
	});

	it('titles a stopped auto-search with the media', () => {
		const rendered = renderNotification({
			event: 'search_attention',
			media: { type: 'movie', title: 'Film', year: 2026 },
			attention: { reason: 'failure_cap', count: 5 },
			summary: 'Automatic search stopped after 5 failed downloads in a row'
		});

		expect(rendered.title).toBe('Search needs attention: Film (2026)');
		expect(rendered.body).toBe('Automatic search stopped after 5 failed downloads in a row');
	});

	it('titles a search on add that gave up with the media and its last error', () => {
		const rendered = renderNotification({
			event: 'search_attention',
			media: { type: 'series', title: 'Show', year: 2025 },
			attention: {
				reason: 'retries_exhausted',
				count: 5,
				error: 'No indexer available: A (temporarily paused)'
			},
			summary: 'Search on add gave up after 5 attempts'
		});

		expect(rendered.title).toBe('Search needs attention: Show (2025)');
		expect(rendered.body).toContain('Search on add gave up after 5 attempts');
		expect(rendered.fields).toContainEqual({
			name: 'Error',
			value: 'No indexer available: A (temporarily paused)'
		});
	});
});

describe('task failure rendering', () => {
	it('titles a failed task with its label and carries the error', () => {
		const message = renderNotification({
			event: 'task_failed',
			task: { name: 'Missing Content Search', error: 'indexer timeout' }
		});

		expect(message.title).toBe('Task failed: Missing Content Search');
		expect(message.body).toContain('indexer timeout');
		expect(message.fields).toEqual(
			expect.arrayContaining([{ name: 'Error', value: 'indexer timeout' }])
		);
	});

	it('carries a poster into imageUrl', () => {
		const message = renderNotification({
			event: 'import',
			media: { type: 'movie', title: 'Dune', posterUrl: 'https://image.tmdb.org/t/p/w500/x.jpg' }
		});
		expect(message.imageUrl).toBe('https://image.tmdb.org/t/p/w500/x.jpg');
	});
});

describe('health and disk event rendering', () => {
	it('renders a failed download with its client and error', () => {
		const message = renderNotification({
			event: 'download_failed',
			releaseName: 'Dune.2021.1080p.WEB-DL',
			download: { client: 'qBittorrent', error: 'Torrent has no seeders' }
		});
		expect(message.title).toBe('Download failed: Dune.2021.1080p.WEB-DL');
		expect(message.body).toContain('Torrent has no seeders');
		expect(message.fields).toEqual(
			expect.arrayContaining([{ name: 'Download client', value: 'qBittorrent' }])
		);
	});

	it('renders an indexer health issue', () => {
		const message = renderNotification({
			event: 'health_issue',
			health: { source: 'indexer', name: 'NZBgeek', message: 'HTTP 503' }
		});
		expect(message.title).toBe('Health issue: NZBgeek');
		expect(message.fields).toEqual(
			expect.arrayContaining([
				{ name: 'Indexer', value: 'NZBgeek' },
				{ name: 'Error', value: 'HTTP 503' }
			])
		);
	});

	it('renders low disk space with readable sizes', () => {
		const GiB = 1024 ** 3;
		const message = renderNotification({
			event: 'low_disk_space',
			disk: {
				path: '/media/movies',
				label: 'Movies',
				freeBytes: 5 * GiB,
				totalBytes: 2000 * GiB,
				thresholdBytes: 10 * GiB
			},
			summary: 'Root folder Movies is running out of space'
		});
		expect(message.title).toBe('Low disk space: Movies');
		expect(message.fields).toEqual(
			expect.arrayContaining([
				{ name: 'Path', value: '/media/movies' },
				{ name: 'Free space', value: '5.0 GiB of 2.0 TiB' },
				{ name: 'Threshold', value: '10.0 GiB' }
			])
		);
	});

	it('sums up the AI translations of a series', () => {
		const rendered = renderNotification({
			event: 'subtitle_translation_completed',
			media: { type: 'series', title: 'Show', year: 2002 },
			translation: {
				translated: 3,
				attention: 0,
				skipped: 1,
				languages: ['it'],
				costUsd: 0.0421,
				errors: []
			},
			summary: 'AI subtitle translation: 3 translated'
		});

		expect(rendered.title).toBe('Subtitles translated: Show (2002)');
		expect(rendered.color).toBe(eventColor('subtitle_translation_completed'));
		expect(rendered.fields).toEqual(
			expect.arrayContaining([
				{ name: 'Language', value: 'IT' },
				{ name: 'Translated', value: '3' },
				{ name: 'Skipped', value: '1' },
				{ name: 'Cost', value: '$0.04' }
			])
		);
		expect(rendered.fields.some((f) => f.name === 'Needs attention')).toBe(false);
	});

	it('shows the budget and the spend when the monthly budget stops translations', () => {
		const rendered = renderNotification({
			event: 'subtitle_translation_attention',
			translation: {
				reason: 'budget',
				translated: 0,
				attention: 1,
				skipped: 0,
				languages: ['it'],
				budgetUsd: 5,
				spentUsd: 4.98
			},
			summary: "This month's AI translation budget is reached"
		});

		expect(rendered.title).toBe('Subtitle translation needs attention');
		expect(rendered.fields).toEqual(
			expect.arrayContaining([
				{ name: 'Monthly budget', value: '$5.00' },
				{ name: 'Spent', value: '$4.98' }
			])
		);
		expect(rendered.fields.some((f) => f.name === 'Translated')).toBe(false);
	});
});

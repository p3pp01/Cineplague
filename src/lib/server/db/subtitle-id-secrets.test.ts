import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { stripApiKeyParam, stripApiKeysFromSubtitleIds } from './subtitle-id-secrets.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

function database(): Database.Database {
	const sqlite = new Database(':memory:');
	databases.push(sqlite);
	sqlite.exec(`
		CREATE TABLE subtitles (id text PRIMARY KEY NOT NULL, provider_subtitle_id text);
		CREATE TABLE subtitle_history (id text PRIMARY KEY NOT NULL, provider_subtitle_id text);
	`);
	return sqlite;
}

describe('stripApiKeyParam', () => {
	it('drops the api_key parameter and an empty query string', () => {
		expect(stripApiKeyParam('/subtitle/1-2.zip?api_key=secret')).toBe('/subtitle/1-2.zip');
		expect(stripApiKeyParam('/dl?id=3&api_key=secret&lang=en')).toBe('/dl?id=3&lang=en');
		expect(stripApiKeyParam('/subtitle/1-2.zip')).toBe('/subtitle/1-2.zip');
	});
});

describe('stripApiKeysFromSubtitleIds', () => {
	it('cleans stored ids in every table present, and is a no-op on a second run', () => {
		const sqlite = database();
		const insert = (table: string, id: string, value: string | null) =>
			sqlite
				.prepare(`INSERT INTO ${table} (id, provider_subtitle_id) VALUES (?, ?)`)
				.run(id, value);
		insert('subtitles', 's1', '/subtitle/3735348-8657085.zip?api_key=secret');
		insert('subtitles', 's2', '8524931');
		insert('subtitles', 's3', null);
		insert('subtitle_history', 'h1', '/subtitle/3735348-8657085.zip?api_key=secret');
		insert('subtitle_history', 'h2', 'stream:2');

		// subtitle_blacklist is missing here: absent tables are skipped.
		expect(stripApiKeysFromSubtitleIds(sqlite)).toEqual({ subtitles: 1, subtitle_history: 1 });

		const values = sqlite
			.prepare(
				`SELECT provider_subtitle_id AS v FROM subtitles
				 UNION ALL SELECT provider_subtitle_id FROM subtitle_history`
			)
			.all()
			.map((row) => (row as { v: string | null }).v);
		expect(values).toEqual([
			'/subtitle/3735348-8657085.zip',
			'8524931',
			null,
			'/subtitle/3735348-8657085.zip',
			'stream:2'
		]);
		expect(stripApiKeysFromSubtitleIds(sqlite)).toEqual({});
	});
});

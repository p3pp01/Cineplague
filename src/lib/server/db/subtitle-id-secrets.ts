import type Database from 'better-sqlite3';

/**
 * Stored subtitle ids that carry a provider API key.
 *
 * SubDL's search API returns download URLs with the account's `api_key`
 * appended, and the provider stored them as-is in `provider_subtitle_id`.
 * The provider now stores the path only and adds the key at download time;
 * this removes the key from the rows saved before that. It runs on every
 * start and only touches rows that still match, so it is a no-op once clean.
 *
 * Not a numbered migration: it changes data only, and must keep running for a
 * database restored from a backup taken before the fix.
 */

const TABLES = ['subtitles', 'subtitle_history', 'subtitle_blacklist'] as const;

/** `id` without its `api_key` query parameter (and without a `?` left empty). */
export function stripApiKeyParam(id: string): string {
	const queryStart = id.indexOf('?');
	if (queryStart === -1) return id;
	const hashStart = id.indexOf('#', queryStart);
	const end = hashStart === -1 ? id.length : hashStart;
	const kept = id
		.slice(queryStart + 1, end)
		.split('&')
		.filter((part) => part !== '' && !/^api_key(?:=|$)/i.test(part));
	return id.slice(0, queryStart) + (kept.length > 0 ? `?${kept.join('&')}` : '') + id.slice(end);
}

/** Strip `api_key` from every stored subtitle id; returns the rows changed per table. */
export function stripApiKeysFromSubtitleIds(sqlite: Database.Database): Record<string, number> {
	const changed: Record<string, number> = {};
	const tableExists = sqlite.prepare(
		`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`
	);

	sqlite.transaction(() => {
		for (const table of TABLES) {
			if (!tableExists.get(table)) continue;
			const rows = sqlite
				.prepare(
					`SELECT rowid AS rid, provider_subtitle_id AS value FROM "${table}"
					 WHERE provider_subtitle_id LIKE '%api_key%'`
				)
				.all() as Array<{ rid: number; value: string }>;
			const update = sqlite.prepare(
				`UPDATE "${table}" SET provider_subtitle_id = ? WHERE rowid = ?`
			);
			let count = 0;
			for (const row of rows) {
				const cleaned = stripApiKeyParam(row.value);
				if (cleaned === row.value) continue;
				update.run(cleaned, row.rid);
				count++;
			}
			if (count > 0) changed[table] = count;
		}
	})();

	return changed;
}

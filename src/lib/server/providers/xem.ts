/**
 * TheXEM client - TVDB to scene episode mapping.
 *
 * XEM refuses requests without a real User-Agent (the runtime's default "node"
 * gets HTTP 403), so every request names the app.
 */

import { parseXemMap, type XemMapEntry } from '#lib/server/metadata/xem-absolute.js';

const BASE = 'https://thexem.info';
const REQUEST_TIMEOUT_MS = 15_000;
const USER_AGENT = 'Cinephage/1.0';

/** Thrown when XEM cannot be reached or answers with an error: not a "not found". */
export class XemUnavailableError extends Error {}

/**
 * Full XEM map of a show, keyed by its TVDB id. Null when XEM does not know
 * the show; throws XemUnavailableError when XEM cannot be read.
 */
export async function getXemTvdbMap(tvdbId: number): Promise<XemMapEntry[] | null> {
	let response: Response;
	try {
		response = await fetch(`${BASE}/map/all?id=${encodeURIComponent(String(tvdbId))}&origin=tvdb`, {
			headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		throw new XemUnavailableError(
			`XEM request failed: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	if (!response.ok) throw new XemUnavailableError(`XEM returned HTTP ${response.status}`);

	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new XemUnavailableError('XEM returned a body that is not JSON');
	}
	return parseXemMap(body);
}

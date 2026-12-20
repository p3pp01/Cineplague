import { describe, expect, it } from 'vitest';
import { __testing } from './index.js';

const { isSensitiveObjectKey, redactString } = __testing;

/**
 * Regression coverage: the redaction predicate matched exact names and
 * `_`/`-` suffixes only, so camelCase compounds - the exact shape this
 * codebase uses in log payloads - passed through unredacted. SessionProxyService
 * logged `sessionToken: session.token` on every proxied playback segment.
 */
describe('log redaction', () => {
	it.each([
		'apiKey',
		'api_key',
		'api-key',
		'apiToken',
		'authToken',
		'accessToken',
		'refreshToken',
		'sessionToken',
		'adminPassword',
		'proxyPassword',
		'clientSecret',
		'indexerApiKey',
		'password',
		'cookie',
		'cookies',
		'mac',
		'rsskey',
		'sig',
		'hdnts'
	])('treats %s as sensitive', (key) => {
		expect(isSensitiveObjectKey(key)).toBe(true);
	});

	it.each([
		'title',
		'path',
		'resourceUrl',
		'provider',
		'contentType',
		'aggregate',
		'usemagnetlinks'
	])('leaves %s alone', (key) => {
		expect(isSensitiveObjectKey(key)).toBe(false);
	});

	it('redacts camelCase key/value pairs in log strings', () => {
		expect(redactString('sessionToken=abc123 provider=real-debrid')).toBe(
			'sessionToken=[REDACTED] provider=real-debrid'
		);
		expect(redactString('apiToken: xyz789')).toBe('apiToken=[REDACTED]');
	});

	it('still redacts query params and URL userinfo', () => {
		expect(redactString('GET /api/x?api_key=secret123&page=2')).toBe(
			'GET /api/x?api_key=[REDACTED]&page=2'
		);
		expect(redactString('http://user:pass@host/path')).toBe(
			'http://[REDACTED]:[REDACTED]@host/path'
		);
	});
});

describe('log redaction of credential-shaped names and paths', () => {
	it.each([
		['http://portal/play/live.php?stream=1&play_token=Abc123xyz', 'play_token'],
		['https://tracker/rss?apitoken=deadbeef', 'apitoken'],
		['https://tracker/announce?uid=42&torrent_pass=0123456789abcdef', 'torrent_pass'],
		['https://tracker/announce?uid=42&authkey=feedface', 'authkey'],
		['https://site/x?jwt=eyJhbGciOi.payload.sig', 'jwt'],
		['https://portal/stalker?sid=ABCDEF0123', 'sid']
	])('hides the %s query value (%s)', (input, key) => {
		const out = redactString(input);
		expect(out).toContain(`${key}=[REDACTED]`);
		expect(out).not.toMatch(/Abc123xyz|deadbeef|0123456789abcdef|feedface|eyJhbGciOi|ABCDEF0123/);
	});

	it('hides the user id next to a tracker passkey', () => {
		expect(redactString('https://tracker/announce?uid=42&torrent_pass=abc')).toBe(
			'https://tracker/announce?uid=[REDACTED]&torrent_pass=[REDACTED]'
		);
	});

	it('keeps ordinary query values', () => {
		expect(redactString('GET /api/x?page=2&guid=abc-123&sort=title')).toBe(
			'GET /api/x?page=2&guid=abc-123&sort=title'
		);
	});

	it('hides Xtream credentials in stream paths', () => {
		expect(redactString('fetching http://iptv.example:8080/live/alice/s3cret/12345.ts')).toBe(
			'fetching http://iptv.example:8080/live/[REDACTED]/[REDACTED]/12345.ts'
		);
		expect(redactString('http://iptv.example/movie/alice/s3cret/987.mkv')).toBe(
			'http://iptv.example/movie/[REDACTED]/[REDACTED]/987.mkv'
		);
		expect(redactString('http://iptv.example/series/alice/s3cret/55.mp4 failed')).toBe(
			'http://iptv.example/series/[REDACTED]/[REDACTED]/55.mp4 failed'
		);
		expect(
			redactString('http://iptv.example/timeshift/alice/s3cret/60/2026-12-20:10-00/1.ts')
		).toBe('http://iptv.example/timeshift/[REDACTED]/[REDACTED]/60/2026-12-20:10-00/1.ts');
	});

	it("leaves Cinephage's own series and movie routes readable", () => {
		expect(redactString('GET /api/library/series/abc123/seasons/3')).toBe(
			'GET /api/library/series/abc123/seasons/3'
		);
		expect(redactString('GET /api/radarr/movie/the-matrix')).toBe(
			'GET /api/radarr/movie/the-matrix'
		);
	});

	it('hides Telegram bot tokens and webhook secrets', () => {
		expect(
			redactString(
				'POST https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage'
			)
		).toBe('POST https://api.telegram.org/bot[REDACTED]/sendMessage');
		expect(
			redactString('POST https://discord.com/api/webhooks/1234567890/abcDEF_ghi-jkl failed')
		).toBe('POST https://discord.com/api/webhooks/1234567890/[REDACTED] failed');
		expect(redactString('https://hooks.slack.com/services/T0001/B0002/XXXXXXXXXXXXXXXX')).toBe(
			'https://hooks.slack.com/services/T0001/B0002/[REDACTED]'
		);
	});

	it.each(['torrent_pass', 'torrentPass', 'jwt', 'authkey', 'play_token'])(
		'treats the %s field as sensitive',
		(key) => {
			expect(isSensitiveObjectKey(key)).toBe(true);
		}
	);

	it.each(['bypass', 'compass', 'guid'])('leaves the %s field alone', (key) => {
		expect(isSensitiveObjectKey(key)).toBe(false);
	});
});

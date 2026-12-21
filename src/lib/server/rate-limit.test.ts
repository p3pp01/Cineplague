import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';

import { isHttpError } from '@sveltejs/kit';
import {
	assertViewerTmdbAllowance,
	checkApiRateLimit,
	checkViewerTmdbLimit,
	VIEWER_TMDB_LIMIT
} from './rate-limit.js';

function createEvent(
	pathname: string,
	options: {
		authenticatedUser?: boolean;
		apiKey?: boolean;
		userAgent?: string;
		/** Simulates a peer the adapter cannot attribute (no socket address). */
		unattributable?: boolean;
		/** A forwarded peer header as a reverse proxy would send it. */
		forwardedFor?: string;
	} = {}
): RequestEvent {
	const headers: Record<string, string> = {
		'user-agent': options.userAgent ?? 'vitest-agent'
	};
	if (options.forwardedFor) headers['x-forwarded-for'] = options.forwardedFor;
	const request = new Request(`http://localhost${pathname}`, { headers });

	return {
		request,
		url: new URL(request.url),
		locals: {
			correlationId: 'test-correlation-id',
			user: options.authenticatedUser
				? ({
						id: 'test-user',
						name: 'Test Admin',
						email: 'admin@example.com',
						emailVerified: false,
						image: null,
						username: 'admin',
						displayUsername: 'admin',
						role: 'admin',
						language: 'en',
						banned: false,
						banReason: null,
						banExpires: null,
						createdAt: new Date(),
						updatedAt: new Date()
					} as App.Locals['user'])
				: null,
			session: null,
			apiKey: options.apiKey ? 'test-api-key' : null,
			apiKeyPermissions: null
		},
		getClientAddress: () =>
			options.unattributable ? (undefined as unknown as string) : '127.0.0.1'
	} as unknown as RequestEvent;
}

describe('checkApiRateLimit', () => {
	it('does not throw when the peer address cannot be resolved', () => {
		// adapter-node has no socket peer for some transports; getClientAddress()
		// then returns undefined. Reading .startsWith on it used to throw out of
		// the request gate, so every such request answered 500 before routing.
		const userAgent = `unattributable-${Date.now()}`;

		// The forwarded header is what makes the missing address reach
		// isPrivateIp() - a proxy in front of the app always sends it.
		expect(() =>
			checkApiRateLimit(
				createEvent('/api/system/status', {
					unattributable: true,
					userAgent,
					forwardedFor: '203.0.113.7'
				})
			)
		).not.toThrow();
	});

	it('does not throttle normal authenticated browsing', () => {
		// A page load plus its parallel API calls is well under a hundred
		// requests; the limit must never bite during ordinary use.
		const userAgent = `auth-browse-${Date.now()}`;
		for (let i = 0; i < 100; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/library/series', {
					authenticatedUser: true,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	it('still caps authenticated API traffic, at a higher ceiling', () => {
		// Authenticated requests used to be exempt entirely, so any viewer could
		// loop a fan-out endpoint without bound. They now get their own bucket:
		// normal UI use stays far below it, a scripted loop does not.
		const userAgent = `auth-loop-${Date.now()}`;
		let blockedResponse: Response | null = null;

		for (let i = 0; i < 3001; i++) {
			blockedResponse = checkApiRateLimit(
				createEvent('/api/library/movies', {
					authenticatedUser: true,
					userAgent
				})
			);
			if (blockedResponse) break;
		}

		expect(blockedResponse).not.toBeNull();
		expect(blockedResponse?.status).toBe(429);
	});

	it('continues to rate limit unauthenticated API requests', () => {
		const userAgent = `unauth-user-${Date.now()}`;
		let blockedResponse: Response | null = null;

		for (let i = 0; i < 101; i++) {
			blockedResponse = checkApiRateLimit(createEvent('/api/library/movies', { userAgent }));
		}

		expect(blockedResponse).not.toBeNull();
		expect(blockedResponse?.status).toBe(429);
	});

	it('never applies the shared in-memory limiter to auth endpoints (Better Auth owns them)', () => {
		const userAgent = `auth-route-${Date.now()}`;
		for (let i = 0; i < 50; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/auth/sign-in/email', {
					authenticatedUser: false,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	it('bypasses shared limiter for validated streaming api-key traffic', () => {
		const userAgent = `streaming-api-key-${Date.now()}`;

		for (let i = 0; i < 80; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/streaming/session/movie/123/master.m3u8', {
					apiKey: true,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});
});

function signedIn(pathname: string, id: string, role: 'admin' | 'user'): RequestEvent {
	const event = createEvent(pathname, { authenticatedUser: true });
	event.locals.user = { ...event.locals.user!, id, role } as App.Locals['user'];
	return event;
}

describe('checkViewerTmdbLimit', () => {
	const max = VIEWER_TMDB_LIMIT.maxRequests;
	const exhaust = (id: string, now: number) => {
		for (let i = 0; i < max; i++) {
			expect(checkViewerTmdbLimit(signedIn('/api/tmdb/movie/popular', id, 'user'), now)).toBeNull();
		}
	};

	it('stops a viewer over the limit on every TMDB-backed route, until the window ends', async () => {
		const now = Date.now();
		exhaust('viewer-a', now);

		for (const path of ['/api/tmdb/search/movie', '/api/discover/search']) {
			const response = checkViewerTmdbLimit(signedIn(path, 'viewer-a', 'user'), now);
			expect(response?.status).toBe(429);
			expect(Number(response?.headers.get('retry-after'))).toBeGreaterThan(0);
		}
		// Pages go on to their load, which shows the app's error page.
		for (const path of ['/discover', '/discover/movie/1/__data.json']) {
			const event = signedIn(path, 'viewer-a', 'user');
			expect(checkViewerTmdbLimit(event, now)).toBeNull();
			expect(event.locals.tmdbRetryAfter).toBeGreaterThan(0);
		}

		// Another viewer has their own allowance.
		expect(
			checkViewerTmdbLimit(signedIn('/api/tmdb/movie/popular', 'viewer-b', 'user'), now)
		).toBeNull();

		const later = now + VIEWER_TMDB_LIMIT.windowMs + 1;
		expect(
			checkViewerTmdbLimit(signedIn('/api/tmdb/movie/popular', 'viewer-a', 'user'), later)
		).toBeNull();
	});

	it('leaves admins, anonymous requests and other routes alone', () => {
		const now = Date.now();
		for (let i = 0; i <= max; i++) {
			expect(
				checkViewerTmdbLimit(signedIn('/api/tmdb/movie/popular', 'admin-a', 'admin'), now)
			).toBeNull();
		}
		exhaust('viewer-c', now);
		expect(
			checkViewerTmdbLimit(signedIn('/api/library/movies', 'viewer-c', 'user'), now)
		).toBeNull();
		expect(checkViewerTmdbLimit(signedIn('/discovery', 'viewer-c', 'user'), now)).toBeNull();
		// The music pages read MusicBrainz and Deezer, not TMDB.
		const music = signedIn('/discover/music/artist/abc', 'viewer-c', 'user');
		expect(checkViewerTmdbLimit(music, now)).toBeNull();
		expect(music.locals.tmdbRetryAfter).toBeUndefined();
		expect(checkViewerTmdbLimit(createEvent('/api/tmdb/movie/popular'), now)).toBeNull();
	});
});

describe('assertViewerTmdbAllowance', () => {
	it('lets a page load go on while the viewer is within their allowance', () => {
		const setHeaders = vi.fn();
		const event = signedIn('/discover', 'viewer-d', 'user');
		expect(() => assertViewerTmdbAllowance({ locals: event.locals, setHeaders })).not.toThrow();
		expect(setHeaders).not.toHaveBeenCalled();
	});

	it('refuses the load with a 429 for the error page, with the wait', () => {
		const setHeaders = vi.fn();
		const event = signedIn('/discover', 'viewer-d', 'user');
		event.locals.tmdbRetryAfter = 125;
		let thrown: unknown;
		try {
			assertViewerTmdbAllowance({ locals: event.locals, setHeaders });
		} catch (err) {
			thrown = err;
		}
		expect(isHttpError(thrown, 429)).toBe(true);
		expect((thrown as { body: App.Error }).body).toMatchObject({
			code: 'RATE_LIMITED',
			retryAfter: 125
		});
		expect(setHeaders).toHaveBeenCalledWith({ 'retry-after': '125' });
	});
});

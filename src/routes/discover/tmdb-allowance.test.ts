import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';

const tmdbCalls = vi.hoisted(() => ({ count: 0 }));

// Any TMDB call would show the load got past the allowance check.
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: new Proxy(
		{},
		{
			get: () => () => {
				tmdbCalls.count++;
				throw new Error('TMDB must not be called');
			}
		}
	)
}));

const pages = {
	'/discover': () => import('./+page.server.js'),
	'/discover/movie/[id]': () => import('./movie/[id]/+page.server.js'),
	'/discover/tv/[id]': () => import('./tv/[id]/+page.server.js'),
	'/discover/person/[id]': () => import('./person/[id]/+page.server.js')
};

describe('discover pages over the viewer TMDB allowance', () => {
	for (const [route, loadModule] of Object.entries(pages)) {
		it(`${route} answers 429 before calling TMDB`, async () => {
			tmdbCalls.count = 0;
			const { load } = await loadModule();
			const setHeaders = vi.fn();
			const event = {
				params: { id: '1' },
				url: new URL('http://localhost/discover'),
				locals: { user: { id: 'viewer', role: 'user' }, tmdbRetryAfter: 90 },
				setHeaders
			};

			let thrown: unknown;
			try {
				await (load as (event: unknown) => unknown)(event);
			} catch (err) {
				thrown = err;
			}

			expect(isHttpError(thrown, 429), route).toBe(true);
			expect(setHeaders).toHaveBeenCalledWith({ 'retry-after': '90' });
			expect(tmdbCalls.count).toBe(0);
		});
	}
});

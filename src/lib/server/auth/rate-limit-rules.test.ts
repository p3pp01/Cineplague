import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
	ACCOUNT_CHANGE_RATE_LIMIT,
	AUTH_RATE_LIMIT_CUSTOM_RULES,
	SIGN_IN_RATE_LIMIT
} from './rate-limit-rules.js';

type WildcardMatch = (pattern: string) => (path: string) => boolean;

// Better Auth's own matcher, the one its rate limiter applies to custom rule
// keys. It is not in the package's exports, so it is loaded by file path.
async function loadWildcardMatch(): Promise<WildcardMatch> {
	const file = resolve(process.cwd(), 'node_modules/better-auth/dist/utils/wildcard.mjs');
	const mod = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
		wildcardMatch: WildcardMatch;
	};
	return mod.wildcardMatch;
}

async function ruleFor(path: string) {
	const wildcardMatch = await loadWildcardMatch();
	const key = Object.keys(AUTH_RATE_LIMIT_CUSTOM_RULES).find((pattern) =>
		pattern.includes('*') ? wildcardMatch(pattern)(path) : pattern === path
	) as keyof typeof AUTH_RATE_LIMIT_CUSTOM_RULES | undefined;
	return key === undefined ? undefined : AUTH_RATE_LIMIT_CUSTOM_RULES[key];
}

describe('Better Auth credential rate limits', () => {
	it.each(['/sign-in/username', '/sign-in/email', '/sign-in/social/github'])(
		'gives %s the login rule instead of the built-in 3 per 10 seconds',
		async (path) => {
			expect(await ruleFor(path)).toEqual(SIGN_IN_RATE_LIMIT);
		}
	);

	it.each(['/sign-up/email', '/change-password', '/change-email'])(
		'gives %s the account-change rule',
		async (path) => {
			expect(await ruleFor(path)).toEqual(ACCOUNT_CHANGE_RATE_LIMIT);
		}
	);

	it('keeps sign-out unlimited', async () => {
		expect(await ruleFor('/sign-out')).toBe(false);
	});

	it('leaves other endpoints to the global limit', async () => {
		expect(await ruleFor('/get-session')).toBeUndefined();
	});

	it('allows at most a thousand login attempts a day per address', () => {
		const perDay = (SIGN_IN_RATE_LIMIT.max * 86_400) / SIGN_IN_RATE_LIMIT.window;
		expect(perDay).toBeLessThanOrEqual(1000);
	});
});

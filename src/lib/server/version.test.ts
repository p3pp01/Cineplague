import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAppCommit } from './version.js';

describe('resolveAppCommit', () => {
	afterEach(() => vi.unstubAllEnvs());

	it("prefers the build's own commit to the image's", () => {
		vi.stubEnv('APP_COMMIT', '11a2de5f');
		expect(resolveAppCommit('dc7cea96')).toBe('dc7cea96');
	});

	it("falls back to the image's commit when the build has none", () => {
		vi.stubEnv('APP_COMMIT', '11a2de5f');
		expect(resolveAppCommit('')).toBe('11a2de5f');
	});

	it('is unknown when neither is set', () => {
		vi.stubEnv('APP_COMMIT', '');
		expect(resolveAppCommit('')).toBe('unknown');
	});
});

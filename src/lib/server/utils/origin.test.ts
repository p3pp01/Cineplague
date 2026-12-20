import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	isLocalNetworkOrigin,
	isTrustedOrigin,
	isTrustedRequestOrigin,
	toOrigin
} from './origin.js';

const ENV_KEYS = ['BETTER_AUTH_TRUSTED_ORIGINS', 'BETTER_AUTH_URL', 'ORIGIN'] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		saved.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = saved.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('toOrigin', () => {
	it('keeps scheme, host and port of an http(s) URL', () => {
		expect(toOrigin('https://cine.example/app?x=1')).toBe('https://cine.example');
		expect(toOrigin('http://10.0.0.2:3000/')).toBe('http://10.0.0.2:3000');
	});

	it('rejects malformed and non-http(s) values instead of returning "null"', () => {
		expect(toOrigin('not a url')).toBeNull();
		expect(toOrigin('file:///etc/passwd')).toBeNull();
		expect(toOrigin('foo:bar')).toBeNull();
		expect(toOrigin('data:text/html,hi')).toBeNull();
	});
});

describe('isTrustedOrigin', () => {
	it('never trusts the opaque "null" origin, even from a non-http entry', () => {
		process.env.BETTER_AUTH_TRUSTED_ORIGINS = 'foo:bar,http://cinephage.local';
		expect(isTrustedOrigin('null')).toBe(false);
		expect(isTrustedOrigin('http://cinephage.local')).toBe(true);
	});

	it('does not trust an arbitrary private-network origin', () => {
		// The CSRF guard and Better Auth origin check must not accept a page
		// hosted on the LAN (or on another port of this same host, whose
		// cookies the browser still sends because SameSite ignores the port).
		expect(isLocalNetworkOrigin('http://192.168.1.5:8080')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.5:8080')).toBe(false);
		expect(isTrustedOrigin('http://127.0.0.1:9999')).toBe(false);
		expect(isTrustedOrigin('http://[::1]:9999')).toBe(false);
	});

	it('trusts an operator-configured origin exactly', () => {
		process.env.BETTER_AUTH_TRUSTED_ORIGINS = 'http://cinephage.local,http://192.168.1.100:3000';
		expect(isTrustedOrigin('http://cinephage.local')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.100:3000')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.100:3001')).toBe(false);
	});
});

describe('isTrustedRequestOrigin', () => {
	it('keeps local-network requests trusted for forwarded-header resolution', () => {
		expect(isTrustedRequestOrigin('http://192.168.1.5:3000')).toBe(true);
		expect(isTrustedRequestOrigin('https://media.example.com')).toBe(false);
	});
});

describe('isLocalNetworkOrigin', () => {
	it.each([
		'http://100.100.1.1:3000',
		'http://100.127.255.254',
		'http://[fd7a:115c:a1e0::1]:3000',
		'http://[fc00::1]',
		'http://[::1]:3000',
		'http://192.168.1.10'
	])('treats %s as local', (origin) => {
		expect(isLocalNetworkOrigin(origin)).toBe(true);
	});

	it.each([
		'http://100.63.255.255',
		'http://100.128.0.1',
		'http://[2001:db8::1]',
		'https://cine.example'
	])('does not treat %s as local', (origin) => {
		expect(isLocalNetworkOrigin(origin)).toBe(false);
	});

	it('still does not trust a Tailscale origin for cross-site requests', () => {
		expect(isTrustedOrigin('http://100.100.1.1:3000')).toBe(false);
	});
});

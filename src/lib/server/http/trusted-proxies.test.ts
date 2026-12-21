import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getRateLimitKey } from '../rate-limit.js';
import { configuredProxyCidrs, isConfiguredProxy } from './trusted-proxies.js';

const CDN = '172.70.216.44';
const CLIENT = '203.0.113.7';

function eventFrom(peer: string, forwardedFor: string): RequestEvent {
	const request = new Request('http://localhost/api/library/movies', {
		headers: { 'x-forwarded-for': forwardedFor }
	});
	return {
		request,
		url: new URL(request.url),
		locals: {},
		getClientAddress: () => peer
	} as unknown as RequestEvent;
}

describe('trusted proxies from TRUSTED_PROXY_ADDRESSES', () => {
	let saved: string | undefined;

	beforeEach(() => {
		saved = process.env.TRUSTED_PROXY_ADDRESSES;
	});

	afterEach(() => {
		if (saved === undefined) delete process.env.TRUSTED_PROXY_ADDRESSES;
		else process.env.TRUSTED_PROXY_ADDRESSES = saved;
	});

	it('parses addresses and CIDRs, skipping invalid entries', () => {
		process.env.TRUSTED_PROXY_ADDRESSES =
			' 172.24.0.1 , 172.64.0.0/13,2606:4700::/32, nope, 10.0.0.0/99';
		expect(configuredProxyCidrs()).toEqual(['172.24.0.1/32', '172.64.0.0/13', '2606:4700::/32']);
		expect(isConfiguredProxy(CDN)).toBe(true);
		expect(isConfiguredProxy('::ffff:172.70.1.1')).toBe(true);
		expect(isConfiguredProxy('2606:4700:10::1')).toBe(true);
		expect(isConfiguredProxy(CLIENT)).toBe(false);
		expect(isConfiguredProxy('not-an-ip')).toBe(false);
	});

	it('is empty when the variable is unset', () => {
		delete process.env.TRUSTED_PROXY_ADDRESSES;
		expect(configuredProxyCidrs()).toEqual([]);
		expect(isConfiguredProxy(CDN)).toBe(false);
	});

	it('keys anonymous rate limits on the client behind a declared CDN', () => {
		process.env.TRUSTED_PROXY_ADDRESSES = '172.24.0.1/32,172.64.0.0/13';
		const key = getRateLimitKey(eventFrom('172.24.0.1', `${CLIENT}, ${CDN}`), 'api');
		expect(key).toContain(CLIENT);
		expect(key).not.toContain(CDN);
	});

	it('stops at the CDN edge when the CDN is not declared', () => {
		delete process.env.TRUSTED_PROXY_ADDRESSES;
		const key = getRateLimitKey(eventFrom('172.24.0.1', `${CLIENT}, ${CDN}`), 'api');
		expect(key).toContain(CDN);
	});

	it('cannot be steered by entries a client adds to the left', () => {
		process.env.TRUSTED_PROXY_ADDRESSES = '172.24.0.1/32,172.64.0.0/13';
		const key = getRateLimitKey(eventFrom('172.24.0.1', `198.51.100.1, ${CLIENT}, ${CDN}`), 'api');
		expect(key).toContain(CLIENT);
	});
});
